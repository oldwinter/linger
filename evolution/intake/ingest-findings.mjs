import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import {
  MAX_SUMMARY_LENGTH,
  MAX_TITLE_LENGTH,
  formatViolationForFinding,
  parseFormalReportBatch,
  sanitizeRepoRelativePath,
  sanitizeReproCommand,
  sanitizeTextPaths,
  truncateDeterministic,
} from "../formal-report-parser.mjs";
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

/**
 * Adapts a single formal report or batch of reports into validated `p0`
 * `formal-verify` findings using the shared fail-closed SSOT formal report
 * parser (`evolution/formal-report-parser.mjs`).
 */
export function adaptFormalVerificationBatch(input, options = {}) {
  const findings = [];
  const parsed = parseFormalReportBatch(input, options);
  const errors = [...parsed.errors];
  const defaultNow = options.now ?? new Date().toISOString();

  for (const violation of parsed.violations) {
    const formatted = formatViolationForFinding(violation, options.repoRoot);
    const raw = violation.rawEntry ?? {};
    const candidate = {
      schema_version: SCHEMA_VERSION,
      source: "formal-verify",
      severity: "p0",
      owner_role: raw.owner_role ?? options.ownerRole ?? "evolver",
      title: formatted.title,
      summary: formatted.summary,
      repro_command: violation.reproCommand,
      evidence_paths: violation.evidencePaths,
      estimated_score_impact: raw.estimated_score_impact ?? 15,
      upstream_touch_risk: raw.upstream_touch_risk ?? "low",
      created_at: violation.createdAt ?? defaultNow,
    };

    if (raw.autonomy_tier !== undefined) {
      candidate.autonomy_tier = raw.autonomy_tier;
    }
    if (raw.touches_evaluator !== undefined) {
      candidate.touches_evaluator = raw.touches_evaluator;
    }
    if (raw.schema_breaking !== undefined) {
      candidate.schema_breaking = raw.schema_breaking;
    }

    const validation = validateFinding(candidate, options);
    if (!validation.valid) {
      errors.push(validation.errors.join("; "));
      continue;
    }
    findings.push(validation.normalized);
  }

  return {
    findings,
    skippedNonBugCount: parsed.passedCount,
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
  const pushEvidence = (entry) => {
    const safe = sanitizeRepoRelativePath(entry, options.repoRoot);
    if (safe && !evidencePaths.includes(safe)) {
      evidencePaths.push(safe);
    }
  };
  pushEvidence(result.patch_path);
  if (Array.isArray(result.evidence_paths)) {
    for (const entry of result.evidence_paths) {
      pushEvidence(entry);
    }
  }

  const sanitizedSuite = sanitizeTextPaths(suite, options.repoRoot);
  const sanitizedInvariant = sanitizeTextPaths(invariant, options.repoRoot);
  const rawSummary =
    typeof result.summary === "string" && result.summary.trim().length > 0
      ? sanitizeTextPaths(result.summary, options.repoRoot)
      : `Formal verification suite ${sanitizedSuite} found a code bug violating invariant ${sanitizedInvariant}.`;

  const candidate = {
    schema_version: SCHEMA_VERSION,
    source: "formal-verify",
    severity: "p0",
    owner_role: result.owner_role ?? "evolver",
    title: truncateDeterministic(
      `[formal-verify] ${sanitizedSuite}: ${sanitizedInvariant} violated`,
      MAX_TITLE_LENGTH,
    ),
    summary: truncateDeterministic(rawSummary, MAX_SUMMARY_LENGTH),
    repro_command:
      typeof result.repro_command === "string" &&
      result.repro_command.trim().length > 0
        ? sanitizeReproCommand(result.repro_command, "", options.repoRoot)
        : "",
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
