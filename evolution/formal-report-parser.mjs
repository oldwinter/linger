// Shared single-source-of-truth parser and fail-closed evaluator for formal
// verification reports consumed by both `evolution/collect-scorecard.mjs` and
// `evolution/intake/ingest-findings.mjs`.

import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = path.resolve(MODULE_DIR, "..");

export const MAX_TITLE_LENGTH = 180;
export const MAX_SUMMARY_LENGTH = 2000;
export const MAX_REASON_LENGTH = 300;
export const MAX_REPRO_COMMAND_LENGTH = 500;
export const MAX_EVIDENCE_PATH_LENGTH = 260;
const MAX_JOINED_REASONS = 10;

const PASS_OR_NON_BUG_STATUSES = new Set([
  "pass",
  "passed",
  "ok",
  "skipped",
  "model_drift",
]);
const FAIL_STATUSES = new Set([
  "violated",
  "updated_bug",
  "fail",
  "failed",
  "error",
]);
const REPO_ROOT_SEGMENTS_RE =
  /(?:^|\/)((?:apps|packages|services|scripts|evolution|contracts|mobile|docs|skills|\.agents|\.github)\/.+)$/;
const ISO_TIMESTAMP_RE =
  /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))?$/;
const INLINE_ISO_TIMESTAMP_RE =
  /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})\b/g;
const REPLAY_TOKEN_RE = /\btpbt\d+_[A-Za-z0-9_-]+\b/g;
const UUID_RE =
  /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const LONG_HEX_RE = /\b(?:0x[0-9a-f]{4,}|[0-9a-f]{12,})\b/gi;
const WINDOWS_ABS_PATH_RE = /(?:[A-Za-z]:[\\/]|\\\\)[^\s"'`<>()[\]{},;]+/g;
const POSIX_ABS_PATH_RE =
  /(?<![:/A-Za-z0-9._-])\/(?:[A-Za-z0-9._-]+\/)+[A-Za-z0-9._-]+\/?/g;

export function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function finiteNumber(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function validIsoTimestamp(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!ISO_TIMESTAMP_RE.test(trimmed) || Number.isNaN(Date.parse(trimmed))) {
    return null;
  }
  return trimmed;
}

function shortHash(text) {
  return createHash("sha256").update(String(text)).digest("hex").slice(0, 8);
}

function stripControlChars(text) {
  let out = "";
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 0x09 || code === 0x0a || code === 0x0d || code >= 0x20) {
      if (code !== 0x7f) out += text[i];
    }
  }
  return out;
}

function collapseWhitespace(text) {
  return stripControlChars(String(text ?? ""))
    .replace(/\s+/g, " ")
    .trim();
}

export function truncateDeterministic(text, maxLength) {
  const clean = collapseWhitespace(text);
  if (clean.length <= maxLength) return clean;
  const suffix = `... [${shortHash(clean)}]`;
  const keep = Math.max(1, maxLength - suffix.length);
  return `${clean.slice(0, keep).trimEnd()}${suffix}`;
}

function isAbsoluteLikePath(normalizedPosix) {
  return (
    normalizedPosix.startsWith("/") ||
    /^[A-Za-z]:\//.test(normalizedPosix) ||
    normalizedPosix.startsWith("file://")
  );
}

function hasParentTraversal(normalizedPosix) {
  return normalizedPosix.split("/").some((segment) => segment === "..");
}

function safeBasename(normalizedPosix) {
  const stripped = normalizedPosix.replace(/\/+$/, "");
  const parts = stripped.split("/").filter(Boolean);
  const last = parts[parts.length - 1] ?? "";
  if (!last || last === "." || last === ".." || /^[A-Za-z]:$/.test(last)) {
    return null;
  }
  return last;
}

/**
 * Normalizes a reported path into a safe repository-relative POSIX path, or
 * returns null if the path cannot be represented without leaking a host
 * absolute path or parent directory traversal.
 */
export function sanitizeRepoRelativePath(
  rawPath,
  repoRoot = DEFAULT_REPO_ROOT,
) {
  if (typeof rawPath !== "string") return null;
  const cleaned = stripControlChars(rawPath).trim();
  if (cleaned.length === 0) return null;

  let posix = cleaned.replaceAll("\\", "/");
  if (posix.startsWith("file://")) {
    posix = posix.slice("file://".length);
    if (/^\/[A-Za-z]:\//.test(posix)) {
      posix = posix.slice(1);
    }
  }

  if (isAbsoluteLikePath(posix)) {
    if (repoRoot) {
      const repoPosix = path
        .resolve(repoRoot)
        .replaceAll("\\", "/")
        .replace(/\/+$/, "");
      if (posix.startsWith(`${repoPosix}/`)) {
        const rel = posix.slice(repoPosix.length + 1);
        if (rel.length > 0 && !hasParentTraversal(rel)) {
          return truncateDeterministic(rel, MAX_EVIDENCE_PATH_LENGTH);
        }
      }
    }
    const repoMatch = REPO_ROOT_SEGMENTS_RE.exec(posix);
    if (repoMatch && !hasParentTraversal(repoMatch[1])) {
      return truncateDeterministic(repoMatch[1], MAX_EVIDENCE_PATH_LENGTH);
    }
    return null;
  }

  const normalized = path.posix.normalize(posix).replace(/^\.\//, "");
  if (
    normalized.length === 0 ||
    normalized === "." ||
    normalized.startsWith("/") ||
    hasParentTraversal(normalized)
  ) {
    return null;
  }
  return truncateDeterministic(normalized, MAX_EVIDENCE_PATH_LENGTH);
}

/**
 * Sanitizes any absolute path occurrences inside free-form text (messages,
 * errors, repro commands) by rewriting repo paths to repo-relative form and
 * collapsing arbitrary host paths to their basename.
 */
export function sanitizeTextPaths(text, repoRoot = DEFAULT_REPO_ROOT) {
  const clean = collapseWhitespace(text);
  if (clean.length === 0) return "";

  const rewritePathToken = (token) => {
    const repoRel = sanitizeRepoRelativePath(token, repoRoot);
    if (repoRel) return repoRel;
    const posix = token.replaceAll("\\", "/");
    return safeBasename(posix) ?? "<path>";
  };

  return clean
    .replace(WINDOWS_ABS_PATH_RE, rewritePathToken)
    .replace(POSIX_ABS_PATH_RE, rewritePathToken);
}

function sanitizeIdentifier(raw, repoRoot = DEFAULT_REPO_ROOT) {
  if (typeof raw !== "string") return null;
  const cleaned = collapseWhitespace(raw);
  if (cleaned.length === 0) return null;
  const posix = cleaned.replaceAll("\\", "/");
  if (isAbsoluteLikePath(posix)) {
    const repoRel = sanitizeRepoRelativePath(cleaned, repoRoot);
    if (repoRel) return repoRel;
    return safeBasename(posix);
  }
  return sanitizeTextPaths(cleaned, repoRoot);
}

export function sanitizeReproCommand(
  rawCommand,
  fallbackCommand,
  repoRoot = DEFAULT_REPO_ROOT,
) {
  if (typeof rawCommand !== "string") return fallbackCommand;
  const cleaned = collapseWhitespace(rawCommand);
  if (cleaned.length === 0) return fallbackCommand;

  const tokens = cleaned.split(" ");
  let hadUnmappedAbsolute = false;
  const sanitizedTokens = tokens.map((token) => {
    const posix = token.replaceAll("\\", "/");
    if (!isAbsoluteLikePath(posix)) {
      return sanitizeTextPaths(token, repoRoot);
    }
    const repoRel = sanitizeRepoRelativePath(token, repoRoot);
    if (repoRel) return repoRel;
    hadUnmappedAbsolute = true;
    return safeBasename(posix) ?? "<path>";
  });

  if (hadUnmappedAbsolute && fallbackCommand) {
    return fallbackCommand;
  }
  return truncateDeterministic(
    sanitizedTokens.join(" "),
    MAX_REPRO_COMMAND_LENGTH,
  );
}

function collectSanitizedEvidencePaths(
  entry,
  extraPaths = [],
  repoRoot = DEFAULT_REPO_ROOT,
) {
  const out = [];
  const push = (value) => {
    const safe = sanitizeRepoRelativePath(value, repoRoot);
    if (safe && !out.includes(safe)) {
      out.push(safe);
    }
  };
  push(entry?.patch_path);
  if (Array.isArray(entry?.evidence_paths)) {
    for (const item of entry.evidence_paths) push(item);
  }
  for (const item of extraPaths) push(item);
  return out;
}

function formatErrorElement(err, repoRoot = DEFAULT_REPO_ROOT) {
  if (typeof err === "string") {
    const sanitized = sanitizeTextPaths(err, repoRoot);
    return sanitized.length > 0
      ? truncateDeterministic(sanitized, MAX_REASON_LENGTH)
      : "(empty error entry)";
  }
  try {
    const serialized = JSON.stringify(err);
    const text = serialized !== undefined ? serialized : String(err);
    return truncateDeterministic(
      sanitizeTextPaths(text, repoRoot),
      MAX_REASON_LENGTH,
    );
  } catch {
    return truncateDeterministic(
      sanitizeTextPaths(String(err), repoRoot),
      MAX_REASON_LENGTH,
    );
  }
}

export function normalizeFingerprintLabel(
  rawText,
  repoRoot = DEFAULT_REPO_ROOT,
) {
  const sanitized = sanitizeTextPaths(rawText, repoRoot)
    .replace(INLINE_ISO_TIMESTAMP_RE, "<ts>")
    .replace(REPLAY_TOKEN_RE, "<replay>")
    .replace(UUID_RE, "<id>")
    .replace(LONG_HEX_RE, "<hex>");
  const collapsed = collapseWhitespace(sanitized);
  if (collapsed.length === 0) return null;
  return truncateDeterministic(collapsed, 72);
}

function formatJoinedReasons(reasons) {
  if (reasons.length <= MAX_JOINED_REASONS) {
    return reasons.join("; ");
  }
  const head = reasons.slice(0, MAX_JOINED_REASONS).join("; ");
  return `${head}; ... (+${reasons.length - MAX_JOINED_REASONS} more)`;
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

function validateNonNegativeField(obj, key, label, errors) {
  if (!hasOwn(obj, key) || obj[key] === undefined || obj[key] === null) {
    return { present: false, valid: true, value: null };
  }
  const value = finiteNumber(obj[key]);
  if (value === null || value < 0) {
    errors.push(`${label}.${key} must be a non-negative finite number`);
    return { present: true, valid: false, value: null };
  }
  return { present: true, valid: true, value };
}

/**
 * Evaluates a single mutationChecks object (top-level object, array element, or
 * per-model mutationChecks) using identical fail-closed semantics for both
 * scorecard and intake.
 */
export function evaluateMutationCheckItem(
  item,
  label = "mutationChecks",
  repoRoot = DEFAULT_REPO_ROOT,
) {
  if (!isPlainObject(item)) {
    return {
      status: "invalid",
      reasons: [],
      errors: [`${label} must be a JSON object`],
      weight: 0,
    };
  }

  const reasons = [];
  const errors = [];

  if (
    hasOwn(item, "ok") &&
    item.ok !== undefined &&
    item.ok !== null &&
    typeof item.ok !== "boolean"
  ) {
    errors.push(`${label}.ok must be a boolean`);
  } else if (item.ok === false) {
    reasons.push("ok=false");
  }

  if (
    hasOwn(item, "passed") &&
    item.passed !== undefined &&
    item.passed !== null &&
    typeof item.passed !== "boolean"
  ) {
    errors.push(`${label}.passed must be a boolean`);
  } else if (item.passed === false) {
    reasons.push("passed=false");
  }

  let verdictPass = false;
  if (
    hasOwn(item, "verdict") &&
    item.verdict !== undefined &&
    item.verdict !== null
  ) {
    if (typeof item.verdict !== "string") {
      errors.push(`${label}.verdict must be a string`);
    } else {
      const normalizedVerdict = item.verdict.trim();
      if (normalizedVerdict === "PASS" || normalizedVerdict === "pass") {
        verdictPass = true;
      } else {
        reasons.push(`verdict=${normalizedVerdict || "(empty)"}`);
      }
    }
  }

  let exitCodePass = false;
  if (
    hasOwn(item, "exitCode") &&
    item.exitCode !== undefined &&
    item.exitCode !== null
  ) {
    const code = finiteNumber(item.exitCode);
    if (code === null) {
      errors.push(`${label}.exitCode must be a finite number`);
    } else if (code !== 0) {
      reasons.push(`exitCode=${code}`);
    } else {
      exitCodePass = true;
    }
  }

  const failedField = validateNonNegativeField(item, "failed", label, errors);
  if (
    failedField.valid &&
    failedField.value !== null &&
    failedField.value > 0
  ) {
    reasons.push(`failed=${failedField.value}`);
  }

  const expectedField = validateNonNegativeField(
    item,
    "expectedMutations",
    label,
    errors,
  );
  const killedField = validateNonNegativeField(
    item,
    "killedMutations",
    label,
    errors,
  );
  if (
    expectedField.valid &&
    killedField.valid &&
    expectedField.value !== null &&
    killedField.value !== null &&
    killedField.value < expectedField.value
  ) {
    reasons.push(`killedMutations=${killedField.value}/${expectedField.value}`);
  }

  if (
    hasOwn(item, "errors") &&
    item.errors !== undefined &&
    item.errors !== null
  ) {
    if (!Array.isArray(item.errors)) {
      errors.push(`${label}.errors must be an array`);
    } else if (item.errors.length > 0) {
      for (const err of item.errors) {
        reasons.push(formatErrorElement(err, repoRoot));
      }
    }
  }

  if (reasons.length > 0) {
    const weight =
      failedField.valid && failedField.value !== null && failedField.value > 0
        ? failedField.value
        : 1;
    return { status: "failed", reasons, errors, weight };
  }

  if (errors.length > 0) {
    return { status: "invalid", reasons: [], errors, weight: 0 };
  }

  const hasExplicitPass =
    item.ok === true ||
    item.passed === true ||
    verdictPass ||
    exitCodePass ||
    (failedField.present && failedField.value === 0) ||
    (expectedField.present &&
      killedField.present &&
      expectedField.value > 0 &&
      killedField.value === expectedField.value);

  if (!hasExplicitPass) {
    return {
      status: "invalid",
      reasons: [],
      errors: [`${label} is missing explicit pass or fail evidence`],
      weight: 0,
    };
  }

  return { status: "passed", reasons: [], errors: [], weight: 0 };
}

function evaluateEntryMutationChecks(
  mutationChecks,
  label,
  repoRoot = DEFAULT_REPO_ROOT,
) {
  if (mutationChecks === undefined || mutationChecks === null) {
    return { reasons: [], errors: [], weight: 0 };
  }
  if (Array.isArray(mutationChecks)) {
    const reasons = [];
    const errors = [];
    let weight = 0;
    for (let index = 0; index < mutationChecks.length; index += 1) {
      const item = mutationChecks[index];
      const res = evaluateMutationCheckItem(
        item,
        `${label}.mutationChecks[${index}]`,
        repoRoot,
      );
      errors.push(...res.errors);
      if (res.status === "failed") {
        const itemLabel =
          isPlainObject(item) && sanitizeIdentifier(item.id, repoRoot)
            ? sanitizeIdentifier(item.id, repoRoot)
            : `item-${index + 1}`;
        reasons.push(
          `mutation ${itemLabel}: ${formatJoinedReasons(res.reasons)}`,
        );
        weight += res.weight;
      }
    }
    return { reasons, errors, weight };
  }
  if (isPlainObject(mutationChecks)) {
    const res = evaluateMutationCheckItem(
      mutationChecks,
      `${label}.mutationChecks`,
      repoRoot,
    );
    return {
      reasons: res.status === "failed" ? res.reasons : [],
      errors: res.errors,
      weight: res.status === "failed" ? res.weight : 0,
    };
  }
  return {
    reasons: [],
    errors: [`${label}.mutationChecks must be an array or object`],
    weight: 0,
  };
}

function resolveModelId(entry, fallbackPrefix, index, repoRoot) {
  for (const field of ["id", "testId", "test", "name"]) {
    const candidate = sanitizeIdentifier(entry?.[field], repoRoot);
    if (candidate) return candidate;
  }
  for (const pathField of ["target", "script", "skill"]) {
    const rel = sanitizeRepoRelativePath(entry?.[pathField], repoRoot);
    if (rel) return rel;
    if (typeof entry?.[pathField] === "string") {
      const base = safeBasename(entry[pathField].replaceAll("\\", "/"));
      if (base) return base;
    }
  }
  return `unnamed-${fallbackPrefix}-${index + 1}`;
}

function parseFormalGateReport(report, options) {
  const repoRoot = options.repoRoot ?? DEFAULT_REPO_ROOT;
  const violations = [];
  const errors = [];
  let passedCount = 0;
  let totalCheckedModels = 0;
  const createdAt = validIsoTimestamp(report.startedAt);

  const processModelList = (key, kind) => {
    if (!hasOwn(report, key) || report[key] === undefined) return;
    if (!Array.isArray(report[key])) {
      errors.push(`formal-gate report field ${key} must be an array`);
      return;
    }
    const suitePrefix =
      kind === "tla-ts" ? "formal-gate/tla-ts" : "formal-gate/tlc";

    for (let index = 0; index < report[key].length; index += 1) {
      const entry = report[key][index];
      totalCheckedModels += 1;
      if (!isPlainObject(entry)) {
        errors.push(`formal-gate ${key}[${index}] must be a JSON object`);
        continue;
      }

      const modelId = resolveModelId(entry, kind, index, repoRoot);
      const entryLabel = `formal-gate ${key}[${index}] (${modelId})`;
      const reasons = [];
      const entryErrors = [];

      if (entry.exitCode !== 0) {
        reasons.push(`exitCode=${String(entry.exitCode ?? "missing")}`);
      }
      if (entry.coverage !== "complete") {
        reasons.push(`coverage=${String(entry.coverage ?? "missing")}`);
      }
      if (
        hasOwn(entry, "verdict") &&
        entry.verdict !== undefined &&
        entry.verdict !== null
      ) {
        if (typeof entry.verdict !== "string") {
          entryErrors.push(`${entryLabel}.verdict must be a string`);
        } else {
          const v = entry.verdict.trim();
          if (v !== "PASS" && v !== "pass") {
            reasons.push(`verdict=${v || "(empty)"}`);
          }
        }
      }

      const leftOnQueueField = validateNonNegativeField(
        entry,
        "leftOnQueue",
        entryLabel,
        entryErrors,
      );
      if (
        leftOnQueueField.valid &&
        leftOnQueueField.value !== null &&
        leftOnQueueField.value > 0
      ) {
        reasons.push(`leftOnQueue=${leftOnQueueField.value}`);
      } else if (isPlainObject(entry.states)) {
        const statesLeftField = validateNonNegativeField(
          entry.states,
          "left",
          `${entryLabel}.states`,
          entryErrors,
        );
        if (
          statesLeftField.valid &&
          statesLeftField.value !== null &&
          statesLeftField.value > 0
        ) {
          reasons.push(`states.left=${statesLeftField.value}`);
        }
      }

      if (
        hasOwn(entry, "ok") &&
        entry.ok !== undefined &&
        entry.ok !== null &&
        typeof entry.ok !== "boolean"
      ) {
        entryErrors.push(`${entryLabel}.ok must be a boolean`);
      } else if (entry.ok === false) {
        reasons.push("ok=false");
      }

      if (
        hasOwn(entry, "passed") &&
        entry.passed !== undefined &&
        entry.passed !== null &&
        typeof entry.passed !== "boolean"
      ) {
        entryErrors.push(`${entryLabel}.passed must be a boolean`);
      } else if (entry.passed === false) {
        reasons.push("passed=false");
      }

      if (
        hasOwn(entry, "errors") &&
        entry.errors !== undefined &&
        entry.errors !== null
      ) {
        if (!Array.isArray(entry.errors)) {
          entryErrors.push(`${entryLabel}.errors must be an array`);
        } else if (entry.errors.length > 0) {
          for (const err of entry.errors) {
            reasons.push(formatErrorElement(err, repoRoot));
          }
        }
      }

      const nestedMutations = evaluateEntryMutationChecks(
        entry.mutationChecks,
        entryLabel,
        repoRoot,
      );
      reasons.push(...nestedMutations.reasons);
      entryErrors.push(...nestedMutations.errors);

      errors.push(...entryErrors);

      if (reasons.length === 0) {
        if (entryErrors.length === 0) {
          passedCount += 1;
        }
        continue;
      }

      const scriptRel = sanitizeRepoRelativePath(entry.script, repoRoot);
      const skillRel = sanitizeRepoRelativePath(entry.skill, repoRoot)?.replace(
        /\/+$/,
        "",
      );
      const defaultRepro =
        kind === "tlc"
          ? scriptRel
            ? `node ${scriptRel}`
            : skillRel
              ? `node ${skillRel}/scripts/check.mjs`
              : "pnpm formal:check"
          : "pnpm formal:check";
      const reproCommand = sanitizeReproCommand(
        entry.repro_command,
        defaultRepro,
        repoRoot,
      );
      const extraEvidence = [];
      if (scriptRel) extraEvidence.push(scriptRel);
      else if (skillRel) extraEvidence.push(`${skillRel}/scripts/check.mjs`);
      else extraEvidence.push("scripts/formal/formal-gate.mjs");
      const evidencePaths = collectSanitizedEvidencePaths(
        entry,
        extraEvidence,
        repoRoot,
      );

      violations.push({
        kind: kind === "tla-ts" ? "formal-gate-tla-ts" : "formal-gate-tlc",
        weight: 1,
        suite: suitePrefix,
        modelId,
        invariant: null,
        reasons,
        summary: null,
        reproCommand,
        evidencePaths,
        states: isPlainObject(entry.states) ? entry.states : null,
        runs: null,
        failedRuns: null,
        replayToken: null,
        rawEntry: entry,
        createdAt: validIsoTimestamp(entry.created_at) ?? createdAt,
      });
    }
  };

  processModelList("models", "tlc");
  processModelList("tlaTsModels", "tla-ts");

  // Top-level mutationChecks (array or object, shared fail-closed evaluator)
  if (
    hasOwn(report, "mutationChecks") &&
    report.mutationChecks !== undefined &&
    report.mutationChecks !== null
  ) {
    if (Array.isArray(report.mutationChecks)) {
      for (let index = 0; index < report.mutationChecks.length; index += 1) {
        const item = report.mutationChecks[index];
        const evaluated = evaluateMutationCheckItem(
          item,
          `formal-gate mutationChecks[${index}]`,
          repoRoot,
        );
        errors.push(...evaluated.errors);
        if (evaluated.status === "passed") {
          passedCount += 1;
          continue;
        }
        if (evaluated.status === "failed") {
          const modelId = resolveModelId(item, "mutation", index, repoRoot);
          const manifestRel = sanitizeRepoRelativePath(
            item.mutationsManifest,
            repoRoot,
          );
          violations.push({
            kind: "formal-gate-mutation",
            weight: evaluated.weight,
            suite: "formal-gate/mutations",
            modelId,
            invariant: null,
            reasons: evaluated.reasons,
            summary: null,
            reproCommand: sanitizeReproCommand(
              item.repro_command,
              "node scripts/formal/formal-gate.mjs --mutate",
              repoRoot,
            ),
            evidencePaths: collectSanitizedEvidencePaths(
              item,
              manifestRel ? [manifestRel] : ["scripts/formal/formal-gate.mjs"],
              repoRoot,
            ),
            states: null,
            runs: null,
            failedRuns: null,
            replayToken: null,
            rawEntry: item,
            createdAt: validIsoTimestamp(item.created_at) ?? createdAt,
          });
        }
      }
    } else if (isPlainObject(report.mutationChecks)) {
      const evaluated = evaluateMutationCheckItem(
        report.mutationChecks,
        "formal-gate mutationChecks",
        repoRoot,
      );
      errors.push(...evaluated.errors);
      if (evaluated.status === "passed") {
        passedCount += 1;
      } else if (evaluated.status === "failed") {
        violations.push({
          kind: "formal-gate-mutation",
          weight: evaluated.weight,
          suite: "formal-gate/mutations",
          modelId:
            sanitizeIdentifier(report.mutationChecks.id, repoRoot) ??
            "mutation-checks",
          invariant: null,
          reasons: evaluated.reasons,
          summary: null,
          reproCommand: sanitizeReproCommand(
            report.mutationChecks.repro_command,
            "node scripts/formal/formal-gate.mjs --mutate",
            repoRoot,
          ),
          evidencePaths: collectSanitizedEvidencePaths(
            report.mutationChecks,
            ["scripts/formal/formal-gate.mjs"],
            repoRoot,
          ),
          states: null,
          runs: null,
          failedRuns: null,
          replayToken: null,
          rawEntry: report.mutationChecks,
          createdAt,
        });
      }
    } else {
      errors.push(
        "formal-gate report field mutationChecks must be an array or object",
      );
    }
  }

  // Top-level formal-gate status / ok / scalar violation checks
  const topReasons = [];
  let topScalarMax = 0;
  if (
    hasOwn(report, "ok") &&
    report.ok !== undefined &&
    report.ok !== null &&
    typeof report.ok !== "boolean"
  ) {
    errors.push("formal-gate report field ok must be a boolean");
  } else if (report.ok === false) {
    topReasons.push("ok=false");
  }

  if (
    hasOwn(report, "passed") &&
    report.passed !== undefined &&
    report.passed !== null &&
    typeof report.passed !== "boolean"
  ) {
    errors.push("formal-gate report field passed must be a boolean");
  } else if (report.passed === false) {
    topReasons.push("passed=false");
  }

  if (
    hasOwn(report, "status") &&
    report.status !== undefined &&
    report.status !== null
  ) {
    if (typeof report.status !== "string") {
      errors.push("formal-gate report field status must be a string");
    } else {
      const norm = report.status.trim().toLowerCase();
      if (!PASS_OR_NON_BUG_STATUSES.has(norm)) {
        topReasons.push(`status=${report.status.trim() || "(empty)"}`);
      }
    }
  }

  if (
    hasOwn(report, "verdict") &&
    report.verdict !== undefined &&
    report.verdict !== null
  ) {
    if (typeof report.verdict !== "string") {
      errors.push("formal-gate report field verdict must be a string");
    } else {
      const norm = report.verdict.trim();
      if (norm !== "PASS" && norm !== "pass") {
        topReasons.push(`verdict=${norm || "(empty)"}`);
      }
    }
  }

  for (const key of ["tla_violations", "violations"]) {
    const field = validateNonNegativeField(
      report,
      key,
      "formal-gate report",
      errors,
    );
    if (field.valid && field.value !== null && field.value > 0) {
      topReasons.push(`${key}=${field.value}`);
      topScalarMax = Math.max(topScalarMax, field.value);
    }
  }

  const currentViolationWeight = violations.reduce(
    (sum, item) => sum + item.weight,
    0,
  );
  if (
    topReasons.length > 0 &&
    (currentViolationWeight === 0 || topScalarMax > currentViolationWeight)
  ) {
    const fallbackWeight =
      currentViolationWeight === 0
        ? Math.max(1, topScalarMax)
        : topScalarMax - currentViolationWeight;
    violations.push({
      kind: "formal-gate-fallback",
      weight: fallbackWeight,
      suite: "formal-gate",
      modelId: "formal-gate",
      invariant: null,
      reasons: topReasons,
      summary: null,
      reproCommand: "pnpm formal:check",
      evidencePaths: ["scripts/formal/formal-gate.mjs"],
      states: null,
      runs: null,
      failedRuns: null,
      replayToken: null,
      rawEntry: null,
      createdAt,
    });
  } else if (
    totalCheckedModels === 0 &&
    violations.length === 0 &&
    errors.length === 0 &&
    passedCount === 0
  ) {
    errors.push("formal-gate report contains no models or tlaTsModels");
  }

  return {
    violations,
    passedCount,
    errors,
    totalViolationCount: violations.reduce((sum, item) => sum + item.weight, 0),
  };
}

function normalizeTearEntry(rawEntry) {
  if (!isPlainObject(rawEntry)) return null;
  if (isPlainObject(rawEntry.report)) {
    const rep = rawEntry.report;
    const primaryFailure =
      rep.failure ?? (Array.isArray(rep.failures) ? rep.failures[0] : null);
    const merged = {
      ...rep,
      id: rawEntry.test ?? rep.testId ?? rep.id ?? rep.name,
      target: rep.target ?? rawEntry.target,
      status: rawEntry.status ?? rep.status,
      verdict: rawEntry.verdict ?? rep.verdict,
      passed:
        typeof rawEntry.passed === "boolean"
          ? rawEntry.passed
          : typeof rep.passed === "boolean"
            ? rep.passed
            : undefined,
      ok:
        typeof rawEntry.ok === "boolean"
          ? rawEntry.ok
          : typeof rep.ok === "boolean"
            ? rep.ok
            : undefined,
      runs: rep.runs ?? rawEntry.runs,
      failed_runs:
        rep.failed_runs ??
        rep.failedRuns ??
        rawEntry.failed_runs ??
        rawEntry.failedRuns,
      replay_token:
        rep.replay_token ??
        rawEntry.replay_token ??
        primaryFailure?.replayToken ??
        null,
      failure_name:
        rep.failure_name ??
        rawEntry.failure_name ??
        primaryFailure?.kind?.name ??
        primaryFailure?.origin?.operator ??
        null,
      failure_message:
        rep.failure_message ??
        rawEntry.failure_message ??
        primaryFailure?.kind?.message ??
        null,
      failure: rep.failure ?? rawEntry.failure,
      failures: rep.failures ?? rawEntry.failures,
      errors: rep.errors ?? rawEntry.errors,
    };
    // Preserve wrapper vs inner status conflict (e.g. wrapper status="fail" with inner status="pass").
    if (
      typeof rawEntry.status === "string" &&
      typeof rep.status === "string" &&
      FAIL_STATUSES.has(rep.status.trim().toLowerCase()) &&
      !FAIL_STATUSES.has(rawEntry.status.trim().toLowerCase())
    ) {
      merged.status = rep.status;
    }
    return merged;
  }

  const primaryFailure =
    rawEntry.failure ??
    (Array.isArray(rawEntry.failures) ? rawEntry.failures[0] : null);
  return {
    ...rawEntry,
    id: rawEntry.id ?? rawEntry.testId ?? rawEntry.test ?? rawEntry.name,
    target: rawEntry.target,
    status: rawEntry.status,
    verdict: rawEntry.verdict,
    failed_runs: rawEntry.failed_runs ?? rawEntry.failedRuns,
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

function parseSingleTearEntry(rawEntry, index, options) {
  const repoRoot = options.repoRoot ?? DEFAULT_REPO_ROOT;
  const entry = normalizeTearEntry(rawEntry);
  if (!entry) {
    return {
      violation: null,
      passed: false,
      errors: [`Tear result entry[${index}] must be a non-null JSON object`],
    };
  }

  const modelId = resolveModelId(entry, "tear", index, repoRoot);
  const label = `Tear result entry "${modelId}"`;
  const reasons = [];
  const errors = [];

  if (
    hasOwn(entry, "passed") &&
    entry.passed !== undefined &&
    entry.passed !== null &&
    typeof entry.passed !== "boolean"
  ) {
    errors.push(`${label}.passed must be a boolean`);
  } else if (entry.passed === false) {
    reasons.push("passed=false");
  }

  if (
    hasOwn(entry, "ok") &&
    entry.ok !== undefined &&
    entry.ok !== null &&
    typeof entry.ok !== "boolean"
  ) {
    errors.push(`${label}.ok must be a boolean`);
  } else if (entry.ok === false) {
    reasons.push("ok=false");
  }

  let statusIsNonBug = false;
  if (
    hasOwn(entry, "status") &&
    entry.status !== undefined &&
    entry.status !== null
  ) {
    if (typeof entry.status !== "string") {
      errors.push(`${label}.status must be a string`);
    } else {
      const norm = entry.status.trim().toLowerCase();
      if (FAIL_STATUSES.has(norm)) {
        reasons.push(`status=${entry.status.trim()}`);
      } else if (PASS_OR_NON_BUG_STATUSES.has(norm)) {
        statusIsNonBug = true;
      } else {
        errors.push(
          `${label} has unrecognized status: ${entry.status.trim() || "(empty)"}`,
        );
      }
    }
  }

  let verdictPass = false;
  if (
    hasOwn(entry, "verdict") &&
    entry.verdict !== undefined &&
    entry.verdict !== null
  ) {
    if (typeof entry.verdict !== "string") {
      errors.push(`${label}.verdict must be a string`);
    } else {
      const norm = entry.verdict.trim();
      if (norm === "PASS" || norm === "pass") {
        verdictPass = true;
      } else {
        reasons.push(`verdict=${norm || "(empty)"}`);
      }
    }
  }

  const failedRunsField = validateNonNegativeField(
    entry,
    "failed_runs",
    label,
    errors,
  );
  if (
    failedRunsField.valid &&
    failedRunsField.value !== null &&
    failedRunsField.value > 0
  ) {
    reasons.push(`failed_runs=${failedRunsField.value}`);
  }

  const cleanFailureName =
    typeof entry.failure_name === "string"
      ? sanitizeTextPaths(entry.failure_name, repoRoot)
      : "";
  if (cleanFailureName.length > 0) {
    reasons.push(
      `assertion=${truncateDeterministic(cleanFailureName, MAX_REASON_LENGTH)}`,
    );
  }

  const cleanFailureMessage =
    typeof entry.failure_message === "string"
      ? sanitizeTextPaths(entry.failure_message, repoRoot)
      : "";
  if (cleanFailureMessage.length > 0) {
    reasons.push(truncateDeterministic(cleanFailureMessage, MAX_REASON_LENGTH));
  }

  // P2-3: Any non-null/non-empty `failure` payload or non-empty `failures`/`errors` array counts as failure.
  let extraFailureText = null;
  if (
    entry.failure !== undefined &&
    entry.failure !== null &&
    entry.failure !== false &&
    entry.failure !== ""
  ) {
    const formatted = formatErrorElement(entry.failure, repoRoot);
    extraFailureText = formatted;
    if (cleanFailureName.length === 0 && cleanFailureMessage.length === 0) {
      reasons.push(`failure=${formatted}`);
    }
  }

  if (
    hasOwn(entry, "failures") &&
    entry.failures !== undefined &&
    entry.failures !== null
  ) {
    if (!Array.isArray(entry.failures)) {
      errors.push(`${label}.failures must be an array`);
    } else if (entry.failures.length > 0) {
      for (const item of entry.failures) {
        const formatted = formatErrorElement(item, repoRoot);
        if (!extraFailureText) extraFailureText = formatted;
        reasons.push(`failure=${formatted}`);
      }
    }
  }

  if (
    hasOwn(entry, "errors") &&
    entry.errors !== undefined &&
    entry.errors !== null
  ) {
    if (!Array.isArray(entry.errors)) {
      errors.push(`${label}.errors must be an array`);
    } else if (entry.errors.length > 0) {
      for (const err of entry.errors) {
        const formatted = formatErrorElement(err, repoRoot);
        if (!extraFailureText) extraFailureText = formatted;
        reasons.push(formatted);
      }
    }
  }

  if (reasons.length === 0) {
    if (errors.length > 0) {
      return { violation: null, passed: false, errors };
    }
    if (entry.passed === true || statusIsNonBug || verdictPass) {
      return { violation: null, passed: true, errors: [] };
    }
    return {
      violation: null,
      passed: false,
      errors: [`${label} is missing explicit pass or fail status`],
    };
  }

  // P3-3: Build a deterministic, collision-resistant failure label.
  // Keep explicit `failure_name` / `invariant` stable across runs; when absent,
  // derive a normalized label from `failure_message` / failure payload / reasons.
  const explicitInvariant =
    cleanFailureName.length > 0
      ? truncateDeterministic(cleanFailureName, 72)
      : typeof entry.invariant === "string" &&
          sanitizeTextPaths(entry.invariant, repoRoot).length > 0
        ? truncateDeterministic(
            sanitizeTextPaths(entry.invariant, repoRoot),
            72,
          )
        : null;
  const derivedLabel =
    explicitInvariant ??
    (cleanFailureMessage.length > 0
      ? normalizeFingerprintLabel(cleanFailureMessage, repoRoot)
      : null) ??
    (extraFailureText
      ? normalizeFingerprintLabel(extraFailureText, repoRoot)
      : null) ??
    normalizeFingerprintLabel(reasons[0], repoRoot) ??
    "invariant";

  const targetRel = sanitizeRepoRelativePath(entry.target, repoRoot);
  const defaultRepro = targetRel
    ? `node evolution/guards/run-tear-suite.mjs --runs 200 -- ${targetRel}`
    : "node evolution/guards/run-tear-suite.mjs --runs 200";
  const reproCommand = sanitizeReproCommand(
    entry.repro_command,
    defaultRepro,
    repoRoot,
  );
  const evidencePaths = collectSanitizedEvidencePaths(
    entry,
    targetRel ? [targetRel] : ["evolution/guards/run-tear-suite.mjs"],
    repoRoot,
  );

  return {
    violation: {
      kind: "tear-model",
      weight: 1,
      suite: "tear",
      modelId,
      invariant: derivedLabel,
      reasons,
      summary: null,
      reproCommand,
      evidencePaths,
      states: null,
      runs: finiteNumber(entry.runs),
      failedRuns: failedRunsField.valid ? (failedRunsField.value ?? 0) : 0,
      replayToken:
        typeof entry.replay_token === "string" &&
        entry.replay_token.trim().length > 0
          ? truncateDeterministic(entry.replay_token, 120)
          : null,
      targetDisplay:
        targetRel ??
        (typeof entry.target === "string"
          ? safeBasename(entry.target.replaceAll("\\", "/"))
          : null),
      rawEntry: entry,
      createdAt: validIsoTimestamp(entry.created_at),
    },
    passed: false,
    errors,
  };
}

function parseTearSuiteReport(report, options) {
  const repoRoot = options.repoRoot ?? DEFAULT_REPO_ROOT;
  const violations = [];
  const errors = [];
  let passedCount = 0;

  const entriesKey = hasOwn(report, "results")
    ? "results"
    : hasOwn(report, "tests")
      ? "tests"
      : hasOwn(report, "suites")
        ? "suites"
        : null;

  let entryCount = 0;
  if (entriesKey !== null) {
    if (!Array.isArray(report[entriesKey])) {
      errors.push(`Tear report field ${entriesKey} must be an array`);
    } else {
      entryCount = report[entriesKey].length;
      for (let index = 0; index < report[entriesKey].length; index += 1) {
        const res = parseSingleTearEntry(
          report[entriesKey][index],
          index,
          options,
        );
        errors.push(...res.errors);
        if (res.violation) violations.push(res.violation);
        else if (res.passed) passedCount += 1;
      }
    }
  }

  const discoveredField = validateNonNegativeField(
    report,
    "discovered_models",
    "Tear report",
    errors,
  );
  const executedField = validateNonNegativeField(
    report,
    "executed_models",
    "Tear report",
    errors,
  );
  if (
    discoveredField.valid &&
    executedField.valid &&
    discoveredField.value !== null &&
    executedField.value !== null &&
    executedField.value < discoveredField.value
  ) {
    violations.push({
      kind: "tear-incomplete",
      weight: discoveredField.value - executedField.value,
      suite: "tear-suite",
      modelId: "tear-suite",
      invariant: "incomplete model execution",
      reasons: [
        `executed ${executedField.value} of ${discoveredField.value} discovered models`,
      ],
      summary: null,
      reproCommand: "node evolution/guards/run-tear-suite.mjs --runs 200",
      evidencePaths: ["evolution/guards/run-tear-suite.mjs"],
      states: null,
      runs: null,
      failedRuns: null,
      replayToken: null,
      rawEntry: null,
      createdAt: null,
    });
  }

  // P2-1 & P2-2: Check all top-level failure flags and scalar violation counters.
  const topReasons = [];
  let topScalarMax = 0;

  if (
    hasOwn(report, "ok") &&
    report.ok !== undefined &&
    report.ok !== null &&
    typeof report.ok !== "boolean"
  ) {
    errors.push("Tear report field ok must be a boolean");
  } else if (report.ok === false) {
    topReasons.push("ok=false");
  }

  if (
    hasOwn(report, "passed") &&
    report.passed !== undefined &&
    report.passed !== null &&
    typeof report.passed !== "boolean"
  ) {
    errors.push("Tear report field passed must be a boolean");
  } else if (report.passed === false) {
    topReasons.push("passed=false");
  }

  if (
    hasOwn(report, "status") &&
    report.status !== undefined &&
    report.status !== null
  ) {
    if (typeof report.status !== "string") {
      errors.push("Tear report field status must be a string");
    } else {
      const norm = report.status.trim().toLowerCase();
      if (!PASS_OR_NON_BUG_STATUSES.has(norm)) {
        topReasons.push(`status=${report.status.trim() || "(empty)"}`);
      }
    }
  }

  if (
    hasOwn(report, "verdict") &&
    report.verdict !== undefined &&
    report.verdict !== null
  ) {
    if (typeof report.verdict !== "string") {
      errors.push("Tear report field verdict must be a string");
    } else {
      const norm = report.verdict.trim();
      if (norm !== "PASS" && norm !== "pass") {
        topReasons.push(`verdict=${norm || "(empty)"}`);
      }
    }
  }

  for (const key of ["tla_violations", "violations", "failed_models"]) {
    const field = validateNonNegativeField(report, key, "Tear report", errors);
    if (field.valid && field.value !== null && field.value > 0) {
      topReasons.push(`${key}=${field.value}`);
      topScalarMax = Math.max(topScalarMax, field.value);
    }
  }

  if (
    hasOwn(report, "errors") &&
    report.errors !== undefined &&
    report.errors !== null
  ) {
    if (!Array.isArray(report.errors)) {
      errors.push("Tear report field errors must be an array");
    } else if (report.errors.length > 0) {
      for (const err of report.errors) {
        topReasons.push(formatErrorElement(err, repoRoot));
      }
    }
  }

  const currentViolationWeight = violations.reduce(
    (sum, item) => sum + item.weight,
    0,
  );
  if (
    topReasons.length > 0 &&
    (currentViolationWeight === 0 || topScalarMax > currentViolationWeight)
  ) {
    const fallbackWeight =
      currentViolationWeight === 0
        ? Math.max(1, topScalarMax)
        : topScalarMax - currentViolationWeight;
    violations.push({
      kind: "tear-fallback",
      weight: fallbackWeight,
      suite: "tear-suite",
      modelId: "tear-suite",
      invariant: "formal verification failed",
      reasons: topReasons,
      summary: null,
      reproCommand: "node evolution/guards/run-tear-suite.mjs --runs 200",
      evidencePaths: ["evolution/guards/run-tear-suite.mjs"],
      states: null,
      runs: null,
      failedRuns: null,
      replayToken: null,
      rawEntry: null,
      createdAt: null,
    });
  } else if (
    entryCount === 0 &&
    violations.length === 0 &&
    errors.length === 0
  ) {
    errors.push("Tear formal report contains no executed model results");
  }

  return {
    violations,
    passedCount,
    errors,
    totalViolationCount: violations.reduce((sum, item) => sum + item.weight, 0),
  };
}

function parseScalarSummaryReport(report) {
  const violations = [];
  const errors = [];
  const reasons = [];
  let maxCount = 0;
  let sawValidZero = false;

  for (const key of ["tla_violations", "violations"]) {
    const field = validateNonNegativeField(
      report,
      key,
      "formal summary",
      errors,
    );
    if (field.present && field.valid && field.value !== null) {
      if (field.value > 0) {
        reasons.push(`${key}=${field.value}`);
        maxCount = Math.max(maxCount, field.value);
      } else {
        sawValidZero = true;
      }
    }
  }

  if (
    hasOwn(report, "ok") &&
    report.ok !== undefined &&
    report.ok !== null &&
    typeof report.ok !== "boolean"
  ) {
    errors.push("formal summary field ok must be a boolean");
  } else if (report.ok === false) {
    reasons.push("ok=false");
  }

  if (
    hasOwn(report, "passed") &&
    report.passed !== undefined &&
    report.passed !== null &&
    typeof report.passed !== "boolean"
  ) {
    errors.push("formal summary field passed must be a boolean");
  } else if (report.passed === false) {
    reasons.push("passed=false");
  }

  if (
    hasOwn(report, "status") &&
    report.status !== undefined &&
    report.status !== null
  ) {
    if (typeof report.status !== "string") {
      errors.push("formal summary field status must be a string");
    } else if (
      !PASS_OR_NON_BUG_STATUSES.has(report.status.trim().toLowerCase())
    ) {
      reasons.push(`status=${report.status.trim() || "(empty)"}`);
    }
  }

  if (reasons.length > 0) {
    const weight = Math.max(1, maxCount);
    violations.push({
      kind: "scalar-summary",
      weight,
      suite: "formal-summary",
      modelId: "formal-summary",
      invariant: "invariant violations reported",
      reasons,
      summary: null,
      reproCommand: "pnpm formal:check",
      evidencePaths: ["scripts/formal/formal-gate.mjs"],
      states: null,
      runs: null,
      failedRuns: null,
      replayToken: null,
      rawEntry: report,
      createdAt: validIsoTimestamp(report.created_at),
    });
    return {
      violations,
      passedCount: 0,
      errors,
      totalViolationCount: weight,
    };
  }

  if (errors.length > 0) {
    return { violations: [], passedCount: 0, errors, totalViolationCount: 0 };
  }

  return {
    violations: [],
    passedCount: sawValidZero ? 1 : 0,
    errors: sawValidZero
      ? []
      : ["formal summary contains no measurable violations count"],
    totalViolationCount: 0,
  };
}

function parseLegacyFormalResult(item, options) {
  const repoRoot = options.repoRoot ?? DEFAULT_REPO_ROOT;
  if (item.status === "updated_bug") {
    const suite =
      typeof item.suite === "string"
        ? sanitizeTextPaths(item.suite, repoRoot)
        : "";
    const invariant =
      typeof item.invariant === "string"
        ? sanitizeTextPaths(item.invariant, repoRoot)
        : "";
    const errors = [];
    if (suite.length === 0) {
      errors.push("formal result requires a non-empty suite");
    }
    if (invariant.length === 0) {
      errors.push("formal result requires a non-empty invariant");
    }
    if (errors.length > 0) {
      return { violations: [], passedCount: 0, errors, totalViolationCount: 0 };
    }

    const evidencePaths = collectSanitizedEvidencePaths(item, [], repoRoot);
    const reproCommand =
      typeof item.repro_command === "string" &&
      item.repro_command.trim().length > 0
        ? sanitizeReproCommand(item.repro_command, "", repoRoot)
        : "";
    const summary =
      typeof item.summary === "string" && item.summary.trim().length > 0
        ? truncateDeterministic(
            sanitizeTextPaths(item.summary, repoRoot),
            MAX_SUMMARY_LENGTH,
          )
        : `Formal verification suite ${suite} found a code bug violating invariant ${invariant}.`;

    return {
      violations: [
        {
          kind: "legacy-bug",
          weight: 1,
          suite,
          modelId: suite,
          invariant,
          reasons: [`status=updated_bug`, `invariant=${invariant}`],
          summary,
          reproCommand,
          evidencePaths,
          states: null,
          runs: null,
          failedRuns: null,
          replayToken: null,
          rawEntry: item,
          createdAt: validIsoTimestamp(item.created_at),
        },
      ],
      passedCount: 0,
      errors: [],
      totalViolationCount: 1,
    };
  }

  if (
    typeof item.status === "string" &&
    PASS_OR_NON_BUG_STATUSES.has(item.status.trim().toLowerCase())
  ) {
    return {
      violations: [],
      passedCount: 1,
      errors: [],
      totalViolationCount: 0,
    };
  }

  if (
    typeof item.status === "string" &&
    FAIL_STATUSES.has(item.status.trim().toLowerCase())
  ) {
    const suite = sanitizeIdentifier(item.suite, repoRoot) ?? "formal-verify";
    const invariant =
      sanitizeTextPaths(item.invariant ?? "", repoRoot) || "invariant";
    return {
      violations: [
        {
          kind: "legacy-bug",
          weight: 1,
          suite,
          modelId: suite,
          invariant,
          reasons: [`status=${item.status.trim()}`],
          summary:
            typeof item.summary === "string" && item.summary.trim().length > 0
              ? truncateDeterministic(
                  sanitizeTextPaths(item.summary, repoRoot),
                  MAX_SUMMARY_LENGTH,
                )
              : null,
          reproCommand: sanitizeReproCommand(
            item.repro_command,
            "pnpm formal:check",
            repoRoot,
          ),
          evidencePaths: collectSanitizedEvidencePaths(item, [], repoRoot),
          states: null,
          runs: null,
          failedRuns: null,
          replayToken: null,
          rawEntry: item,
          createdAt: validIsoTimestamp(item.created_at),
        },
      ],
      passedCount: 0,
      errors: [],
      totalViolationCount: 1,
    };
  }

  return {
    violations: [],
    passedCount: 0,
    errors: [
      `unrecognized formal verification status: ${String(item.status ?? "missing")}`,
    ],
    totalViolationCount: 0,
  };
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
    hasOwn(item, "suites") ||
    item.runner === "evolution/guards/run-tear-suite.mjs" ||
    (hasOwn(item, "discovered_models") && hasOwn(item, "executed_models"))
  );
}

function isScalarSummaryReport(item) {
  return hasOwn(item, "tla_violations") || hasOwn(item, "violations");
}

function isLegacyFormalResult(item) {
  return (
    item.status === "updated_bug" ||
    (typeof item.suite === "string" &&
      !hasOwn(item, "passed") &&
      !hasOwn(item, "failed_runs") &&
      !hasOwn(item, "failedRuns") &&
      !hasOwn(item, "testId") &&
      !hasOwn(item, "target") &&
      !hasOwn(item, "failure") &&
      !hasOwn(item, "failures") &&
      !hasOwn(item, "verdict"))
  );
}

function isSingleTearResult(item) {
  return (
    hasOwn(item, "passed") ||
    hasOwn(item, "failed_runs") ||
    hasOwn(item, "failedRuns") ||
    hasOwn(item, "testId") ||
    hasOwn(item, "target") ||
    hasOwn(item, "id") ||
    hasOwn(item, "failure") ||
    hasOwn(item, "failures") ||
    hasOwn(item, "verdict") ||
    item.status === "violated"
  );
}

/**
 * Parses a single formal verification payload (or array of payloads) into a
 * canonical fail-closed result shared by scorecard and intake.
 */
export function parseFormalReport(input, options = {}) {
  if (Array.isArray(input)) {
    return parseFormalReportBatch(input, options);
  }

  if (!isPlainObject(input)) {
    return {
      violations: [],
      passedCount: 0,
      errors: ["formal result must be a non-null JSON object"],
      totalViolationCount: 0,
    };
  }

  if (isFormalGateReport(input)) {
    return parseFormalGateReport(input, options);
  }

  if (isTearSuiteReport(input)) {
    return parseTearSuiteReport(input, options);
  }

  if (isScalarSummaryReport(input)) {
    return parseScalarSummaryReport(input);
  }

  if (isLegacyFormalResult(input)) {
    return parseLegacyFormalResult(input, options);
  }

  if (isSingleTearResult(input)) {
    const single = parseSingleTearEntry(input, options.itemIndex ?? 0, options);
    return {
      violations: single.violation ? [single.violation] : [],
      passedCount: single.passed ? 1 : 0,
      errors: single.errors,
      totalViolationCount: single.violation ? single.violation.weight : 0,
    };
  }

  if (input.ok === false) {
    return {
      violations: [
        {
          kind: "generic-fallback",
          weight: 1,
          suite: "formal-gate",
          modelId: "formal-gate",
          invariant: null,
          reasons: ["ok=false"],
          summary: null,
          reproCommand: "pnpm formal:check",
          evidencePaths: ["scripts/formal/formal-gate.mjs"],
          states: null,
          runs: null,
          failedRuns: null,
          replayToken: null,
          rawEntry: null,
          createdAt: validIsoTimestamp(input.created_at),
        },
      ],
      passedCount: 0,
      errors: [],
      totalViolationCount: 1,
    };
  }

  if (
    typeof input.status === "string" &&
    PASS_OR_NON_BUG_STATUSES.has(input.status.trim().toLowerCase())
  ) {
    return {
      violations: [],
      passedCount: 1,
      errors: [],
      totalViolationCount: 0,
    };
  }

  return {
    violations: [],
    passedCount: 0,
    errors: ["unrecognized formal verification report structure"],
    totalViolationCount: 0,
  };
}

export function parseFormalReportBatch(inputs, options = {}) {
  const items = Array.isArray(inputs) ? inputs : [inputs];
  const violations = [];
  const errors = [];
  let passedCount = 0;

  for (let index = 0; index < items.length; index += 1) {
    const parsed = parseFormalReport(items[index], {
      ...options,
      itemIndex: index,
    });
    violations.push(...parsed.violations);
    passedCount += parsed.passedCount;
    errors.push(...parsed.errors);
  }

  return {
    violations,
    passedCount,
    errors,
    totalViolationCount: violations.reduce((sum, item) => sum + item.weight, 0),
  };
}

/**
 * Formats a parsed ViolationRecord into deterministic, length-bounded,
 * path-sanitized title and summary strings suitable for intake findings.
 */
export function formatViolationForFinding(
  violation,
  repoRoot = DEFAULT_REPO_ROOT,
) {
  const joinedReasons = formatJoinedReasons(
    violation.reasons.map((reason) =>
      truncateDeterministic(
        sanitizeTextPaths(reason, repoRoot),
        MAX_REASON_LENGTH,
      ),
    ),
  );

  let rawTitle;
  let rawSummary;
  switch (violation.kind) {
    case "formal-gate-tlc":
    case "formal-gate-tla-ts":
      rawTitle = `[formal-verify] ${violation.suite}: ${violation.modelId} verification failed`;
      rawSummary = `Formal verification gate (${violation.suite}) failed for model ${violation.modelId}: ${joinedReasons}.${formatStateEvidence(violation.states)}`;
      break;
    case "formal-gate-mutation":
      rawTitle =
        violation.modelId === "mutation-checks"
          ? "[formal-verify] formal-gate/mutations: mutation checks failed"
          : `[formal-verify] formal-gate/mutations: ${violation.modelId} mutation check failed`;
      rawSummary = `Formal verification gate mutation suite failed for ${violation.modelId}: ${joinedReasons}.`;
      break;
    case "formal-gate-fallback":
    case "generic-fallback":
      rawTitle = "[formal-verify] formal-gate: formal verification gate failed";
      rawSummary = `Formal verification gate reported failure (${joinedReasons}) without individual failing model entries (fail-closed fallback).`;
      break;
    case "tear-model": {
      const targetSuffix = violation.targetDisplay
        ? ` (${violation.targetDisplay})`
        : "";
      const runsSuffix =
        violation.runs !== null && violation.runs > 0
          ? ` (runs=${violation.runs}, failed_runs=${violation.failedRuns ?? 0})`
          : "";
      const replaySuffix = violation.replayToken
        ? ` [replay_token=${violation.replayToken}]`
        : "";
      rawTitle = `[formal-verify] tear/${violation.modelId}: ${violation.invariant ?? "invariant"} violated`;
      rawSummary = `Tear formal model ${violation.modelId}${targetSuffix} failed: ${joinedReasons}.${runsSuffix}${replaySuffix}`;
      break;
    }
    case "tear-incomplete":
      rawTitle = "[formal-verify] tear-suite: incomplete model execution";
      rawSummary = `Tear formal suite failed: ${joinedReasons}.`;
      break;
    case "tear-fallback":
      rawTitle = "[formal-verify] tear-suite: formal verification failed";
      rawSummary = `Tear formal suite reported failure (${joinedReasons}) with no individual failing entries.`;
      break;
    case "scalar-summary":
      rawTitle =
        "[formal-verify] formal-summary: invariant violations reported";
      rawSummary = `Formal verification summary reported non-zero violations (${joinedReasons}).`;
      break;
    case "legacy-bug":
    default:
      rawTitle = `[formal-verify] ${violation.suite}: ${violation.invariant ?? "invariant"} violated`;
      rawSummary =
        violation.summary ??
        `Formal verification suite ${violation.suite} failed (${joinedReasons}).`;
      break;
  }

  return {
    title: truncateDeterministic(
      sanitizeTextPaths(rawTitle, repoRoot),
      MAX_TITLE_LENGTH,
    ),
    summary: truncateDeterministic(
      sanitizeTextPaths(rawSummary, repoRoot),
      MAX_SUMMARY_LENGTH,
    ),
  };
}
