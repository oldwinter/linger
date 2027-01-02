// Deterministic JSON output parsers for Oxlint, ast-grep, and Knip pilot runs.
// All parsers fail closed with exitCode and stderr details when a tool exits
// non-zero with empty or malformed output.

const KNIP_LIST_KEYS = [
  "dependencies",
  "devDependencies",
  "unlisted",
  "unresolved",
  "exports",
  "types",
  "duplicates",
  "enumMembers",
];

function parseJsonOrThrow(tool, stdout, { exitCode = 0, stderr = "" } = {}) {
  const trimmed = String(stdout ?? "").trim();
  const errText = String(stderr ?? "").trim();
  const suffix = errText ? `: ${errText}` : "";
  if (!trimmed) {
    throw new Error(
      `${tool} failed (exit ${exitCode}) with empty stdout${suffix}`,
    );
  }
  try {
    return JSON.parse(trimmed);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(
      `${tool} returned invalid JSON (exit ${exitCode})${suffix}: ${detail}`,
      { cause: error },
    );
  }
}

export function parseOxlintOutput(stdout, procMeta) {
  const data = parseJsonOrThrow("oxlint", stdout, procMeta);
  const diagnostics = Array.isArray(data.diagnostics) ? data.diagnostics : [];
  let errors = 0;
  let warnings = 0;
  const byRule = Object.create(null);
  for (const diag of diagnostics) {
    if (diag.severity === "error") errors += 1;
    else warnings += 1;
    const key = `${diag.severity}:${diag.code ?? "unknown"}`;
    byRule[key] = (byRule[key] ?? 0) + 1;
  }
  const topRules = Object.entries(byRule)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10)
    .map(([rule, count]) => ({ rule, count }));
  return {
    scannedFiles:
      typeof data.number_of_files === "number" ? data.number_of_files : null,
    scannedFilesSource: "oxlint-json-number_of_files",
    findingsTotal: diagnostics.length,
    errors,
    warnings,
    details: {
      rulesCount:
        typeof data.number_of_rules === "number" ? data.number_of_rules : null,
      topRules,
    },
  };
}

export function parseAstGrepOutput(
  stdout,
  scannedFiles,
  { exitCode = 0, stderr = "" } = {},
) {
  const trimmed = String(stdout ?? "").trim();
  const items =
    !trimmed && exitCode === 0
      ? []
      : parseJsonOrThrow("ast-grep", stdout, { exitCode, stderr });
  if (!Array.isArray(items)) {
    const errText = String(stderr ?? "").trim();
    throw new Error(
      `ast-grep JSON output was not an array (exit ${exitCode})${errText ? `: ${errText}` : ""}`,
    );
  }
  const byRule = Object.create(null);
  let errors = 0;
  let warnings = 0;
  for (const item of items) {
    const ruleId = item.ruleId ?? "unknown";
    byRule[ruleId] = (byRule[ruleId] ?? 0) + 1;
    if (item.severity === "error") errors += 1;
    else warnings += 1;
  }
  return {
    scannedFiles,
    scannedFilesSource: "target-tree-ts-js-file-walk",
    findingsTotal: items.length,
    errors,
    warnings,
    details: { byRule },
  };
}

export function parseKnipOutput(stdout, scannedFiles, procMeta) {
  const data = parseJsonOrThrow("knip", stdout, procMeta);
  const issues = Array.isArray(data.issues) ? data.issues : [];
  const breakdown = { unusedFiles: 0 };
  for (const key of KNIP_LIST_KEYS) breakdown[key] = 0;
  for (const item of issues) {
    if (Array.isArray(item.files)) breakdown.unusedFiles += item.files.length;
    for (const key of KNIP_LIST_KEYS) {
      if (Array.isArray(item[key])) breakdown[key] += item[key].length;
    }
  }
  const findingsTotal = Object.values(breakdown).reduce((a, b) => a + b, 0);
  return {
    scannedFiles,
    scannedFilesSource: "knip-project-scope-file-walk",
    findingsTotal,
    errors: findingsTotal,
    warnings: 0,
    details: { breakdown },
  };
}
