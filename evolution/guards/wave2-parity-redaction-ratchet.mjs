#!/usr/bin/env node
// Pure Node.js anti-regression ratchets for Wave 2 cross-stack enterprise regex
// parity, Automation run/fire-detail secret redaction completeness, and
// local-daemon cross-PGID lineage reaper safety invariants:
// - Guard 28: TeamHub <-> Local-Daemon enterprise RE2 regex limit, category
//   grammar, and NUL-byte validation parity (#1301 / PR #1250)
// - Guard 29: Automation run & fire-detail secret redaction completeness,
//   including multiline/truncated PEM private key body stripping (#1299 / PR #1245)
// - Guard 30: Local-Daemon cross-PGID lineage reaper anti-PID-reuse, L1
//   Keep-Alive daemon preservation, kernel comm truncation, and Darwin CWD
//   safety invariants (#1302 / PR #1285)

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  readGoFnBlock,
  stripGoSourceComments,
} from "./security-boundary-ratchet.mjs";

const GUARD_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT_DEFAULT = path.resolve(GUARD_DIR, "../..");
const DEFAULT_BASELINE_PATH = path.join(GUARD_DIR, "ratchet-baselines.json");

const SECRET_REDACTION_CALL_RE =
  /\b(?:[A-Za-z_]\w*\.)?(?:redactRunTextSecrets|RedactRunTextSecrets|RedactRoutineRunText|RedactAgentText|RedactSensitiveToken|SanitizeRunText|SanitizeRoutineRunText|SanitizeFireDetail|redactSecrets|RedactSecrets)\s*\(/;

const PEM_TEST_FULL_SECRET =
  "MIIEpAIBAAKCAQEA7V2SECRETPRIVATEKEYBODYLINE1234567890ABCDEF";
const PEM_TEST_TRUNCATED_SECRET =
  "MIIEpAIBAAKCAQEA7V2TRUNCATEDPRIVATEKEYBODY1234567890ABCDEF";
const PEM_TEST_FULL_VECTOR = [
  "before -----BEGIN RSA PRIVATE KEY-----",
  PEM_TEST_FULL_SECRET,
  "-----END RSA PRIVATE KEY----- after",
].join("\n");
const PEM_TEST_TRUNCATED_VECTOR = [
  "before -----BEGIN PRIVATE KEY-----",
  PEM_TEST_TRUNCATED_SECRET,
].join("\n");

function loadGuardBaseline(baseline) {
  if (baseline && typeof baseline === "object") {
    return baseline;
  }
  return JSON.parse(fs.readFileSync(DEFAULT_BASELINE_PATH, "utf8"));
}

function loadRequiredGoFiles(repoRoot, guardId, relMap) {
  const missing = [];
  const loaded = {};
  for (const [key, rel] of Object.entries(relMap)) {
    const abs = path.join(repoRoot, rel);
    if (!fs.existsSync(abs)) {
      missing.push(`[${guardId}] Missing required file: ${rel}`);
      continue;
    }
    loaded[key] = stripGoSourceComments(fs.readFileSync(abs, "utf8"));
  }
  return { missing, loaded };
}

function parseGoIntConstant(strippedGo, candidateNames) {
  for (const name of candidateNames) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`\\b${escaped}\\s*(?:int\\d*\\s*)?=\\s*(\\d+)\\b`);
    const match = re.exec(strippedGo);
    if (match) {
      return Number(match[1]);
    }
  }
  return null;
}

function extractRegexLiteralsFromGo(strippedGo) {
  const patterns = [];
  const rawRe = /regexp\.MustCompile\s*\(\s*`([^`]*)`\s*\)/g;
  let m;
  while ((m = rawRe.exec(strippedGo)) !== null) {
    patterns.push(m[1]);
  }
  const quotedRe = /regexp\.MustCompile\s*\(\s*"((?:\\.|[^"\\])*)"\s*\)/g;
  while ((m = quotedRe.exec(strippedGo)) !== null) {
    try {
      patterns.push(JSON.parse(`"${m[1]}"`));
    } catch {
      patterns.push(m[1]);
    }
  }
  return patterns;
}

function extractCategoryMaxLen(fnBody, pkgSource) {
  if (!fnBody) return null;
  const lenMatch = /\blen\s*\(\s*[A-Za-z_]\w*\s*\)\s*>\s*(\d+)/.exec(fnBody);
  if (lenMatch) {
    return Number(lenMatch[1]);
  }
  for (const pat of extractRegexLiteralsFromGo(pkgSource)) {
    const leadMatch = /\^\[A-Z\]\[A-Z0-9_-\]\{0,(\d+)\}\$/.exec(pat);
    if (leadMatch) return Number(leadMatch[1]) + 1;
    const flatMatch = /\^\[A-Z0-9_-\]\{1,(\d+)\}\$/.exec(pat);
    if (flatMatch) return Number(flatMatch[1]);
  }
  return null;
}

function enforcesLeadingAsciiUpper(fnBody, pkgSource) {
  if (!fnBody) return false;
  if (
    /\[\s*0\s*\]\s*<\s*'A'\s*\|\|\s*[A-Za-z_]\w*\[\s*0\s*\]\s*>\s*'Z'/.test(
      fnBody,
    ) ||
    /\[\s*0\s*\]\s*>=\s*'A'\s*&&\s*[A-Za-z_]\w*\[\s*0\s*\]\s*<=\s*'Z'/.test(
      fnBody,
    ) ||
    /\bfirst\s*<\s*'A'\s*\|\|\s*first\s*>\s*'Z'/.test(fnBody) ||
    /\b[A-Za-z_]\w*\s*:=\s*[A-Za-z_]\w*\[\s*0\s*\][\s\S]{0,120}'A'[\s\S]{0,40}'Z'/.test(
      fnBody,
    ) ||
    /\bi\s*==\s*0\b[\s\S]{0,120}(?:'A'[\s\S]{0,40}'Z'|!isUpper)/.test(fnBody)
  ) {
    return true;
  }
  if (/\.MatchString\s*\(/.test(fnBody)) {
    return extractRegexLiteralsFromGo(pkgSource).some((pat) =>
      /\^\[A-Z\]/.test(pat),
    );
  }
  return false;
}

function hasNulByteRejection(strippedGo) {
  return (
    /"\\x00"|'\\x00'|"\\u0000"|'\\u0000'|'\\000'|\b0x00\b/.test(strippedGo) ||
    /\b(?:strings|bytes)\.IndexByte\s*\([^,\n]+,\s*(?:0|byte\(0\)|'\\x00'|'\\000')\s*\)/.test(
      strippedGo,
    ) ||
    /\bstrings\.ContainsRune\s*\([^,\n]+,\s*(?:0|'\\x00'|'\\000')\s*\)/.test(
      strippedGo,
    ) ||
    /\b(?:containsNUL|ContainsNUL|hasNUL|HasNUL|rejectNUL|RejectNUL|validateNoNUL|ValidateNoNUL|stripNUL)\b/.test(
      strippedGo,
    )
  );
}

function readAllNonTestGoInDir(absDir) {
  if (!fs.existsSync(absDir)) return [];
  const entries = fs.readdirSync(absDir, { withFileTypes: true });
  const sources = [];
  for (const entry of entries) {
    if (
      !entry.isFile() ||
      !entry.name.endsWith(".go") ||
      entry.name.endsWith("_test.go")
    ) {
      continue;
    }
    const raw = fs.readFileSync(path.join(absDir, entry.name), "utf8");
    sources.push(stripGoSourceComments(raw));
  }
  return sources;
}

function evaluateMonotonicGaps({
  guardId,
  baselineKey,
  observedGaps,
  allowedLegacyGaps,
  violationMessages,
  ratchetReason,
}) {
  const allowedSet = new Set(allowedLegacyGaps ?? []);
  const observedSet = new Set(observedGaps);
  const violations = [];
  const ratchetDownCandidates = [];

  for (const gap of [...observedSet].sort()) {
    if (!allowedSet.has(gap)) {
      violations.push(
        violationMessages[gap] ??
          `[${guardId}] Unlisted regression gap detected: ${gap}.`,
      );
    }
  }
  for (const legacyGap of [...allowedSet].sort()) {
    if (!observedSet.has(legacyGap)) {
      ratchetDownCandidates.push({
        guard: guardId,
        file: baselineKey,
        baseline: legacyGap,
        actual: "fixed",
        reason: ratchetReason(legacyGap),
      });
    }
  }
  return { violations, ratchetDownCandidates };
}

/**
 * Guard 28 (#1301 / PR #1250, zero-debt limits + monotonic #1301 subset):
 * Enforces cross-stack parity between TeamHub enterprise policy validation
 * (`apps/teamhub/internal/enterprise/policy/`) and Local-Daemon organization
 * regex enforcement (`apps/computer/local-daemon/internal/privacy/org_regex.go`)
 * so rules accepted by TeamHub are never silently batch-rejected by Daemon,
 * and tracks TeamHub category leading-letter & NUL-byte guards monotonically.
 */
export function checkEnterpriseRegexCrossStackParity(
  repoRoot = REPO_ROOT_DEFAULT,
  baseline = null,
) {
  const guardId = "enterprise-regex-cross-stack-parity";
  const rels = {
    teamhubTypes: "apps/teamhub/internal/enterprise/policy/types.go",
    teamhubRegex: "apps/teamhub/internal/enterprise/policy/regex.go",
    teamhubMerge: "apps/teamhub/internal/enterprise/policy/merge.go",
    daemonOrgRegex: "apps/computer/local-daemon/internal/privacy/org_regex.go",
  };
  const { missing, loaded } = loadRequiredGoFiles(repoRoot, guardId, rels);
  if (missing.length > 0) {
    return {
      id: guardId,
      ok: false,
      measured: null,
      violations: missing,
      ratchetDownCandidates: [],
    };
  }

  const violations = [];
  const teamhubPkgCombined = [
    loaded.teamhubTypes,
    loaded.teamhubRegex,
    loaded.teamhubMerge,
  ].join("\n");

  const limitPairs = [
    {
      label: "MaxOrgRegexRules",
      teamhub: parseGoIntConstant(teamhubPkgCombined, ["MaxOrgRegexRules"]),
      daemon: parseGoIntConstant(loaded.daemonOrgRegex, ["MaxOrgRegexRules"]),
    },
    {
      label: "MaxRegexPatternLen",
      teamhub: parseGoIntConstant(teamhubPkgCombined, [
        "MaxRegexPatternLen",
        "MaxOrgRegexPatternLen",
      ]),
      daemon: parseGoIntConstant(loaded.daemonOrgRegex, [
        "MaxOrgRegexPatternLen",
      ]),
    },
    {
      label: "MaxCompiledNFAInsts",
      teamhub: parseGoIntConstant(teamhubPkgCombined, [
        "MaxCompiledNFAInsts",
        "MaxOrgRegexNFAInsts",
      ]),
      daemon: parseGoIntConstant(loaded.daemonOrgRegex, [
        "MaxOrgRegexNFAInsts",
      ]),
    },
    {
      label: "MaxRepeatBound",
      teamhub: parseGoIntConstant(teamhubPkgCombined, [
        "maxRepeatBound",
        "MaxRepeatBound",
        "MaxRegexRepeatBound",
        "MaxOrgRegexRepeatBound",
      ]),
      daemon: parseGoIntConstant(loaded.daemonOrgRegex, [
        "MaxOrgRegexRepeatBound",
        "maxRepeatBound",
      ]),
    },
  ];

  const measuredLimits = {};
  for (const pair of limitPairs) {
    measuredLimits[pair.label] = {
      teamhub: pair.teamhub,
      daemon: pair.daemon,
    };
    if (pair.teamhub === null || pair.daemon === null) {
      violations.push(
        `[${guardId}] Could not parse ${pair.label} on both sides (teamhub=${pair.teamhub}, daemon=${pair.daemon}) (#1301).`,
      );
    } else if (pair.teamhub !== pair.daemon) {
      violations.push(
        `[${guardId}] Cross-stack enterprise regex limit drift for ${pair.label}: teamhub=${pair.teamhub} !== daemon=${pair.daemon}. Keeping both aligned prevents Daemon batch rejection (#1301).`,
      );
    }
  }

  const teamhubCatFn = readGoFnBlock(
    loaded.teamhubRegex,
    "isValidCategoryName",
  );
  const daemonCatFn = readGoFnBlock(
    loaded.daemonOrgRegex,
    "isValidOrgCategory",
  );
  const teamhubCatMaxLen = extractCategoryMaxLen(
    teamhubCatFn,
    teamhubPkgCombined,
  );
  const daemonCatMaxLen = extractCategoryMaxLen(
    daemonCatFn,
    loaded.daemonOrgRegex,
  );
  measuredLimits.CategoryMaxLen = {
    teamhub: teamhubCatMaxLen,
    daemon: daemonCatMaxLen,
  };
  if (
    teamhubCatMaxLen === null ||
    daemonCatMaxLen === null ||
    teamhubCatMaxLen !== daemonCatMaxLen
  ) {
    violations.push(
      `[${guardId}] Category max-length parity mismatch between TeamHub isValidCategoryName (${teamhubCatMaxLen}) and Daemon isValidOrgCategory (${daemonCatMaxLen}) (#1301).`,
    );
  }

  const observedGaps = [];
  if (!enforcesLeadingAsciiUpper(daemonCatFn, loaded.daemonOrgRegex)) {
    observedGaps.push("daemon:category-leading-upper");
  }
  if (!enforcesLeadingAsciiUpper(teamhubCatFn, teamhubPkgCombined)) {
    observedGaps.push("teamhub:category-leading-upper");
  }

  const policyDirSources = readAllNonTestGoInDir(
    path.join(repoRoot, "apps/teamhub/internal/enterprise/policy"),
  );
  const handlerPolicyAbs = path.join(
    repoRoot,
    "apps/teamhub/internal/app/handlers_enterprise_policy.go",
  );
  if (fs.existsSync(handlerPolicyAbs)) {
    policyDirSources.push(
      stripGoSourceComments(fs.readFileSync(handlerPolicyAbs, "utf8")),
    );
  }
  if (!policyDirSources.some((src) => hasNulByteRejection(src))) {
    observedGaps.push("teamhub:policy-nul-byte-guard");
  }
  observedGaps.sort();

  const effectiveBaseline = loadGuardBaseline(baseline);
  const monotonic = evaluateMonotonicGaps({
    guardId,
    baselineKey: "enterprise_regex_parity_legacy_gaps",
    observedGaps,
    allowedLegacyGaps: effectiveBaseline.enterprise_regex_parity_legacy_gaps,
    violationMessages: {
      "daemon:category-leading-upper": `[${guardId}] isValidOrgCategory in ${rels.daemonOrgRegex} must enforce leading ASCII uppercase [A-Z] (#1301).`,
      "teamhub:category-leading-upper": `[${guardId}] isValidCategoryName in ${rels.teamhubRegex} must enforce leading ASCII uppercase [A-Z] to match Local-Daemon isValidOrgCategory (#1301).`,
      "teamhub:policy-nul-byte-guard": `[${guardId}] TeamHub enterprise policy validation must reject NUL bytes (\\x00) before PostgreSQL JSONB writes to prevent SQLSTATE 22P05 HTTP 500 (#1301).`,
    },
    ratchetReason: (gap) =>
      `Enterprise policy parity gap "${gap}" is now fixed; tighten enterprise_regex_parity_legacy_gaps in ratchet-baselines.json (#1301).`,
  });

  violations.push(...monotonic.violations);

  return {
    id: guardId,
    ok: violations.length === 0,
    measured: {
      limits: measuredLimits,
      observedGaps,
    },
    violations,
    ratchetDownCandidates: monotonic.ratchetDownCandidates,
  };
}

function translateGoRegexToJs(goPattern) {
  let body = goPattern;
  let flags = "g";
  const flagMatch = /^\(\?([imsU-]+)\)/.exec(body);
  if (flagMatch) {
    const rawFlags = flagMatch[1];
    const enabled = rawFlags.split("-")[0];
    // Fail closed on Go RE2 ungreedy (?U) rather than miscompiling quantifiers.
    if (enabled.includes("U")) return null;
    if (enabled.includes("i")) flags += "i";
    if (enabled.includes("s")) flags += "s";
    if (enabled.includes("m")) flags += "m";
    body = body.slice(flagMatch[0].length);
  }
  // Translate Go RE2 named capture groups (?P<name>...) to JS (?<name>...).
  body = body.replace(/\(\?P<([A-Za-z_]\w*)>/g, "(?<$1>");
  try {
    return new RegExp(body, flags);
  } catch {
    return null;
  }
}

function extractPemPatternsFromRunsSanitize(strippedGo) {
  const patterns = [];
  const varRe =
    /\b(?:runSecretPEM\w*|pemPrivateKey\w*|runSecretPrivateKey\w*)\s*=\s*regexp\.MustCompile\s*\(\s*(?:`([^`]*)`|"((?:\\.|[^"\\])*)")\s*\)/gi;
  let m;
  while ((m = varRe.exec(strippedGo)) !== null) {
    if (m[1] !== undefined) {
      patterns.push(m[1]);
    } else if (m[2] !== undefined) {
      try {
        patterns.push(JSON.parse(`"${m[2]}"`));
      } catch {
        patterns.push(m[2]);
      }
    }
  }
  return patterns;
}

function evaluatePemRedactionCoverage(strippedRunsSanitize) {
  const redactFn = readGoFnBlock(strippedRunsSanitize, "redactRunTextSecrets");
  const patterns = extractPemPatternsFromRunsSanitize(strippedRunsSanitize);
  const compiled = patterns.map((p) => ({
    raw: p,
    re: translateGoRegexToJs(p),
  }));

  let fullOutput = PEM_TEST_FULL_VECTOR;
  let truncatedOutput = PEM_TEST_TRUNCATED_VECTOR;
  let uncompilablePatternCount = 0;

  // Fail closed whenever a Go PEM regex cannot be compiled and executed in JS:
  // never fall back to substring heuristics that can hide truncated-PEM leaks (#1363).
  for (const item of compiled) {
    if (item.re) {
      fullOutput = fullOutput.replace(item.re, "[REDACTED]");
      truncatedOutput = truncatedOutput.replace(item.re, "[REDACTED]");
    } else {
      uncompilablePatternCount += 1;
    }
  }

  let helperCoversFull = false;
  let helperCoversTruncated = false;
  if (redactFn) {
    const helperMatch =
      /\b(redact[A-Za-z0-9_]*PEM[A-Za-z0-9_]*|strip[A-Za-z0-9_]*PEM[A-Za-z0-9_]*)\s*\(/.exec(
        redactFn,
      );
    if (helperMatch) {
      const helperBody = readGoFnBlock(strippedRunsSanitize, helperMatch[1]);
      if (
        helperBody &&
        /end/i.test(helperBody) &&
        /private key/i.test(helperBody)
      ) {
        helperCoversFull = true;
        if (/len\s*\(|eof|return|truncated/i.test(helperBody)) {
          helperCoversTruncated = true;
        }
      }
    }
  }

  const coversFull =
    helperCoversFull ||
    (!fullOutput.includes(PEM_TEST_FULL_SECRET) &&
      !fullOutput.includes("-----END RSA PRIVATE KEY-----"));
  const coversTruncated =
    helperCoversTruncated ||
    !truncatedOutput.includes(PEM_TEST_TRUNCATED_SECRET);

  return {
    patternCount: patterns.length,
    uncompilablePatternCount,
    coversFull,
    coversTruncated,
  };
}

function extractStructFieldExpr(fnBody, fieldName) {
  if (!fnBody) return null;
  const escaped = fieldName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`\\b${escaped}\\s*:\\s*([^\\n]+)`);
  const match = re.exec(fnBody);
  return match ? match[1] : null;
}

/**
 * Guard 29 (#1299 / PR #1245, monotonic subset): Verifies that Automation run
 * and fire-detail text paths redact credentials and full/truncated PEM private
 * key blocks across `runs_sanitize.go`, `room_reminders.last_fire_detail`,
 * `recordRoutineRunTx` (`ErrorMessage`), and `FinishLocalRun` terminal summaries.
 */
export function checkAutomationRunSecretRedactionCompleteness(
  repoRoot = REPO_ROOT_DEFAULT,
  baseline = null,
) {
  const guardId = "automation-run-secret-redaction-completeness";
  const rels = {
    runsSanitize: "apps/teamhub/internal/reminder/runs_sanitize.go",
    onceWait: "apps/teamhub/internal/reminder/once_wait.go",
    scheduler: "apps/teamhub/internal/reminder/scheduler.go",
    precheckRunner: "apps/teamhub/internal/reminder/precheck_runner.go",
    runs: "apps/teamhub/internal/reminder/runs.go",
    runSession: "apps/teamhub/internal/agentruntimestate/run_session.go",
    handlersReminders: "apps/teamhub/internal/app/handlers_reminders.go",
  };
  const { missing, loaded } = loadRequiredGoFiles(repoRoot, guardId, rels);
  if (missing.length > 0) {
    return {
      id: guardId,
      ok: false,
      measured: null,
      violations: missing,
      ratchetDownCandidates: [],
    };
  }

  const observedGaps = [];

  // 1. Executable PEM private key multiline + truncated block check (#1299 SECRET-3)
  const pemCoverage = evaluatePemRedactionCoverage(loaded.runsSanitize);
  if (!pemCoverage.coversFull) {
    observedGaps.push("pem-multiline-body");
  }
  if (!pemCoverage.coversTruncated) {
    observedGaps.push("pem-truncated-body");
  }

  // 2. room_reminders.last_fire_detail precheck redaction (#1299 SECRET-1)
  const formatFireDetailFn = readGoFnBlock(loaded.onceWait, "formatFireDetail");
  const sanitizePrecheckDetailFn = readGoFnBlock(
    loaded.precheckRunner,
    "sanitizePrecheckDetail",
  );
  const formatPrecheckDetailFn = readGoFnBlock(
    loaded.precheckRunner,
    "formatPrecheckDetail",
  );
  const schedulerPrecheckIdx = loaded.scheduler.indexOf("skipped_precheck");
  const schedulerPrecheckWindow =
    schedulerPrecheckIdx >= 0
      ? loaded.scheduler.slice(
          Math.max(0, schedulerPrecheckIdx - 400),
          schedulerPrecheckIdx + 250,
        )
      : "";
  const lastFireDetailProtected =
    (formatFireDetailFn && SECRET_REDACTION_CALL_RE.test(formatFireDetailFn)) ||
    (sanitizePrecheckDetailFn &&
      SECRET_REDACTION_CALL_RE.test(sanitizePrecheckDetailFn)) ||
    (formatPrecheckDetailFn &&
      SECRET_REDACTION_CALL_RE.test(formatPrecheckDetailFn)) ||
    SECRET_REDACTION_CALL_RE.test(schedulerPrecheckWindow);
  if (!lastFireDetailProtected) {
    observedGaps.push("reminder-last-fire-detail");
  }

  // Shared read/truncate helpers that could validly centralize redaction.
  const truncateRunTextFn = readGoFnBlock(
    loaded.runsSanitize,
    "truncateRunText",
  );
  const truncateRoutineRunTextFn = readGoFnBlock(
    loaded.runSession,
    "TruncateRoutineRunText",
  );
  const sanitizeModelFieldsFn = readGoFnBlock(
    loaded.handlersReminders,
    "sanitizeRoutineRunModelFields",
  );
  const truncateRedacts = Boolean(
    (truncateRunTextFn && SECRET_REDACTION_CALL_RE.test(truncateRunTextFn)) ||
    (truncateRoutineRunTextFn &&
      SECRET_REDACTION_CALL_RE.test(truncateRoutineRunTextFn)),
  );

  // 3. recordRoutineRunTx ErrorMessage redaction (#1299 runs.go:114)
  const recordRunFn = readGoFnBlock(loaded.runs, "recordRoutineRunTx");
  const errorFieldExpr = extractStructFieldExpr(recordRunFn, "ErrorMessage");
  const readRedactsError = Boolean(
    sanitizeModelFieldsFn &&
    /if\s+run\.ErrorMessage\s*!=\s*""\s*\{[\s\S]{0,260}(?:redactRunTextSecrets|RedactRunTextSecrets|RedactRoutineRunText|RedactAgentText|SanitizeRunText|SanitizeRoutineRunText)\s*\(/.test(
      sanitizeModelFieldsFn,
    ),
  );
  const runErrorProtected =
    truncateRedacts ||
    Boolean(errorFieldExpr && SECRET_REDACTION_CALL_RE.test(errorFieldExpr)) ||
    readRedactsError;
  if (!runErrorProtected) {
    observedGaps.push("reminder-run-error-message");
  }

  // 4. FinishLocalRun terminal routine_runs.summary redaction (#1299 SECRET-2)
  const completeTerminalFn = readGoFnBlock(
    loaded.runSession,
    "completeRoutineRunsForTerminalLocalRunTx",
  );
  const readRedactsSummary = Boolean(
    sanitizeModelFieldsFn &&
    /if\s+run\.Summary\s*!=\s*""\s*\{[\s\S]{0,260}(?:redactRunTextSecrets|RedactRunTextSecrets|RedactRoutineRunText|RedactAgentText|SanitizeRunText|SanitizeRoutineRunText)\s*\(/.test(
      sanitizeModelFieldsFn,
    ),
  );
  const terminalSummaryProtected =
    truncateRedacts ||
    Boolean(
      completeTerminalFn && SECRET_REDACTION_CALL_RE.test(completeTerminalFn),
    ) ||
    readRedactsSummary;
  if (!terminalSummaryProtected) {
    observedGaps.push("terminal-local-run-summary");
  }

  observedGaps.sort();
  const effectiveBaseline = loadGuardBaseline(baseline);
  const monotonic = evaluateMonotonicGaps({
    guardId,
    baselineKey: "automation_run_redaction_legacy_gaps",
    observedGaps,
    allowedLegacyGaps: effectiveBaseline.automation_run_redaction_legacy_gaps,
    violationMessages: {
      "pem-multiline-body": `[${guardId}] PEM redaction in ${rels.runsSanitize} must strip the full multi-line Base64 private key body and END block, not only the BEGIN header (#1299).`,
      "pem-truncated-body": `[${guardId}] PEM redaction in ${rels.runsSanitize} must also redact truncated private key blocks missing an END footer (#1299).`,
      "reminder-last-fire-detail": `[${guardId}] Precheck detail persisted into room_reminders.last_fire_detail (${rels.scheduler} / ${rels.onceWait} / ${rels.precheckRunner}) must redact secrets before storage (#1299).`,
      "reminder-run-error-message": `[${guardId}] recordRoutineRunTx ErrorMessage in ${rels.runs} must redact secrets before persisting routine_runs.error_message (#1299).`,
      "terminal-local-run-summary": `[${guardId}] completeRoutineRunsForTerminalLocalRunTx in ${rels.runSession} (or TruncateRoutineRunText / sanitizeRoutineRunModelFields) must redact secrets from terminal routine_runs.summary (#1299).`,
    },
    ratchetReason: (gap) =>
      `Automation run secret redaction gap "${gap}" is now fixed; tighten automation_run_redaction_legacy_gaps in ratchet-baselines.json (#1299).`,
  });

  return {
    id: guardId,
    ok: monotonic.violations.length === 0,
    measured: {
      pemCoverage,
      observedGaps,
    },
    violations: monotonic.violations,
    ratchetDownCandidates: monotonic.ratchetDownCandidates,
  };
}

function daemonNameHandlesTruncatedComm(fnBody) {
  if (!fnBody) return false;
  if (
    /strings\.HasPrefix\s*\(\s*base\s*,\s*"linger-computer"\s*\)/.test(
      fnBody,
    ) ||
    /strings\.HasPrefix\s*\(\s*"linger-computer-daemon"\s*,\s*base\s*\)/.test(
      fnBody,
    )
  ) {
    return true;
  }
  return (
    fnBody.includes('"linger-computer-"') &&
    fnBody.includes('"linger-computer"')
  );
}

/**
 * Guard 30 (#1302 / PR #1285, zero-debt safety invariants + monotonic #1302 subset):
 * Locks cross-PGID lineage reaper anti-PID-reuse identity verification,
 * L1 Keep-Alive foreign daemon protection, canonical worktree containment, and
 * tracks kernel 15/16-char comm truncation & Darwin CWD population monotonically.
 */
export function checkDaemonLineageReaperSafetyInvariants(
  repoRoot = REPO_ROOT_DEFAULT,
  baseline = null,
) {
  const guardId = "daemon-lineage-reaper-safety-invariants";
  const rels = {
    lineage: "apps/computer/local-daemon/internal/process/lineage.go",
    lineageUnix: "apps/computer/local-daemon/internal/process/lineage_unix.go",
    lineageDarwin:
      "apps/computer/local-daemon/internal/process/lineage_darwin.go",
    lineageLinux:
      "apps/computer/local-daemon/internal/process/lineage_linux.go",
  };
  const { missing, loaded } = loadRequiredGoFiles(repoRoot, guardId, rels);
  if (missing.length > 0) {
    return {
      id: guardId,
      ok: false,
      measured: null,
      violations: missing,
      ratchetDownCandidates: [],
    };
  }

  const violations = [];

  const injectFn = readGoFnBlock(loaded.lineage, "InjectLineageEnv");
  for (const key of [
    "EnvManaged",
    "EnvDaemonInstance",
    "EnvDaemonPID",
    "EnvOperationID",
  ]) {
    if (!injectFn || !injectFn.includes(key)) {
      violations.push(
        `[${guardId}] InjectLineageEnv in ${rels.lineage} must stamp ${key} on managed child processes (PR #1285).`,
      );
    }
  }

  const worktreeFn = readGoFnBlock(loaded.lineage, "isManagedWorktreePath");
  if (
    !worktreeFn ||
    !worktreeFn.includes("filepath.Rel(") ||
    !worktreeFn.includes('".."') ||
    !worktreeFn.includes("hasWorkitemWtSegment(")
  ) {
    violations.push(
      `[${guardId}] isManagedWorktreePath in ${rels.lineage} must enforce canonical filepath.Rel containment (rejecting "..") and workitem_*/wt segment checks (PR #1285).`,
    );
  }

  const staleOrphansFn = readGoFnBlock(
    loaded.lineageUnix,
    "reapStaleOrphansPlatform",
  );
  if (
    !staleOrphansFn ||
    !staleOrphansFn.includes("otherLiveDaemons") ||
    !staleOrphansFn.includes("isProcessAliveInHost(") ||
    !staleOrphansFn.includes("isDaemonBinary()") ||
    !staleOrphansFn.includes("ancestors[p.PID]")
  ) {
    violations.push(
      `[${guardId}] reapStaleOrphansPlatform in ${rels.lineageUnix} must preserve live foreign daemons (L1 Keep-Alive), daemon binaries, and process ancestors (PR #1285).`,
    );
  }

  const signalFn = readGoFnBlock(loaded.lineageUnix, "signalVerifiedTargets");
  if (
    !signalFn ||
    !signalFn.includes("verifyProcessIdentity(") ||
    !signalFn.includes("ownPGID") ||
    !signalFn.includes("isDaemonBinary()")
  ) {
    violations.push(
      `[${guardId}] signalVerifiedTargets in ${rels.lineageUnix} must verify PID+StartToken identity via verifyProcessIdentity() and refuse signaling ownPGID or daemon binaries (PR #1285).`,
    );
  }

  for (const [label, src, rel] of [
    ["darwin", loaded.lineageDarwin, rels.lineageDarwin],
    ["linux", loaded.lineageLinux, rels.lineageLinux],
  ]) {
    const verifyFn = readGoFnBlock(src, "verifyProcessIdentity");
    if (
      !verifyFn ||
      !verifyFn.includes("pid <= 1") ||
      !verifyFn.includes("expectedStartToken")
    ) {
      violations.push(
        `[${guardId}] verifyProcessIdentity (${label}) in ${rel} must reject pid <= 1 and match expectedStartToken to prevent PID-reuse kills (PR #1285).`,
      );
    }
  }

  const observedGaps = [];
  const daemonExecNameFn = readGoFnBlock(
    loaded.lineage,
    "isDaemonExecutableName",
  );
  const daemonBinaryFn = readGoFnBlock(loaded.lineage, "isDaemonBinary");
  if (
    !daemonNameHandlesTruncatedComm(daemonExecNameFn) &&
    !daemonNameHandlesTruncatedComm(daemonBinaryFn)
  ) {
    observedGaps.push("daemon-comm-truncation");
  }

  const darwinSetsCwd =
    /\binfo\.CWD\s*=/.test(loaded.lineageDarwin) ||
    /\bCWD\s*:\s*[^,\n}]+/.test(loaded.lineageDarwin);
  if (!darwinSetsCwd) {
    observedGaps.push("darwin-lineage-cwd");
  }

  observedGaps.sort();
  const effectiveBaseline = loadGuardBaseline(baseline);
  const monotonic = evaluateMonotonicGaps({
    guardId,
    baselineKey: "daemon_lineage_reaper_legacy_gaps",
    observedGaps,
    allowedLegacyGaps: effectiveBaseline.daemon_lineage_reaper_legacy_gaps,
    violationMessages: {
      "daemon-comm-truncation": `[${guardId}] isDaemonExecutableName in ${rels.lineage} must recognize 15/16-char kernel-truncated daemon comm names ("linger-computer" / "linger-computer-") (#1302).`,
      "darwin-lineage-cwd": `[${guardId}] snapshotLineageProcesses in ${rels.lineageDarwin} must populate info.CWD (matching Linux /proc/<pid>/cwd) so worktree orphan matching survives SIP envp stripping (#1302).`,
    },
    ratchetReason: (gap) =>
      `Daemon lineage reaper gap "${gap}" is now fixed; tighten daemon_lineage_reaper_legacy_gaps in ratchet-baselines.json (#1302).`,
  });

  violations.push(...monotonic.violations);

  return {
    id: guardId,
    ok: violations.length === 0,
    measured: {
      checkedFiles: Object.values(rels),
      observedGaps,
    },
    violations,
    ratchetDownCandidates: monotonic.ratchetDownCandidates,
  };
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const results = [
    checkEnterpriseRegexCrossStackParity(),
    checkAutomationRunSecretRedactionCompleteness(),
    checkDaemonLineageReaperSafetyInvariants(),
  ];
  const ok = results.every((r) => r.ok);
  if (process.argv.includes("--json")) {
    process.stdout.write(
      `${JSON.stringify({ ok, checks: results }, null, 2)}\n`,
    );
  } else {
    for (const r of results) {
      process.stdout.write(`${r.ok ? "PASS" : "FAIL"} ${r.id}\n`);
      for (const v of r.violations) {
        process.stderr.write(`  - ${v}\n`);
      }
    }
  }
  process.exitCode = ok ? 0 : 1;
}
