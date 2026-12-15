#!/usr/bin/env node
// Deterministic, zero-dependency static performance scanner for oldwinter/linger.

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  isTestPath,
  resolveDiffFiles,
  toPosix,
  walkFiles,
} from "./lib/walk.mjs";
import { CI_RULES, runCiRules } from "./rules/ci-rules.mjs";
import { GO_RULES, runGoRules } from "./rules/go-rules.mjs";
import {
  NODE_DESKTOP_RULES,
  runNodeDesktopRules,
} from "./rules/node-desktop-rules.mjs";
import { POSTGRES_RULES, runPostgresRules } from "./rules/postgres-rules.mjs";
import { runWebRules, WEB_RULES } from "./rules/web-rules.mjs";

const DEFAULT_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../..",
);
export const ALL_RULES = [
  ...GO_RULES,
  ...POSTGRES_RULES,
  ...NODE_DESKTOP_RULES,
  ...WEB_RULES,
  ...CI_RULES,
];
const SEVERITY_RANK = { info: 0, warn: 1, error: 2 };
const FAIL_VALUES = new Set(["error", "warn", "none"]);
const DOMAIN_ALIASES = {
  go: "go",
  pg: "postgres",
  postgres: "postgres",
  node: "node-desktop",
  desktop: "node-desktop",
  "node-desktop": "node-desktop",
  web: "web",
  ci: "ci",
};

function splitCsv(raw, lower = false) {
  return raw
    .split(",")
    .map((s) => (lower ? s.trim().toLowerCase() : s.trim()))
    .filter(Boolean);
}

export function parseArgs(argv) {
  const opts = {
    base: null,
    paths: null,
    rules: null,
    severity: "warn",
    failOn: "error",
    json: false,
    listRules: false,
    root: DEFAULT_ROOT,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const nextVal = () => {
      if (++i >= argv.length) throw new Error(`Missing value for ${arg}`);
      return argv[i];
    };
    if (arg === "--base") opts.base = nextVal();
    else if (arg === "--paths") opts.paths = splitCsv(nextVal());
    else if (arg === "--rules") opts.rules = splitCsv(nextVal(), true);
    else if (arg === "--severity") opts.severity = nextVal().toLowerCase();
    else if (arg === "--fail-on") opts.failOn = nextVal().toLowerCase();
    else if (arg === "--root") opts.root = path.resolve(nextVal());
    else if (arg === "--json") opts.json = true;
    else if (arg === "--list-rules") opts.listRules = true;
    else if (arg === "--help" || arg === "-h") opts.help = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (!(opts.severity in SEVERITY_RANK)) {
    throw new Error(`Invalid --severity "${opts.severity}"`);
  }
  if (!FAIL_VALUES.has(opts.failOn)) {
    throw new Error(`Invalid --fail-on "${opts.failOn}"`);
  }
  if (opts.base && opts.paths) {
    throw new Error("Pass either --base or --paths, not both");
  }
  return opts;
}

export function selectRules(filterTokens) {
  if (!filterTokens || filterTokens.length === 0) {
    return ALL_RULES.map((rule) => rule.id);
  }
  const selected = new Set();
  for (const token of filterTokens) {
    const domain = DOMAIN_ALIASES[token];
    const matched = ALL_RULES.filter(
      (rule) => rule.id === token || (domain && rule.domain === domain),
    );
    if (matched.length === 0)
      throw new Error(`Unknown rule or domain: ${token}`);
    for (const rule of matched) selected.add(rule.id);
  }
  return [...selected];
}

function loadMigrationGroups(rootDir, sqlFiles, fullMode) {
  const byDir = new Map();
  for (const file of sqlFiles) {
    if (fullMode && !/(?:^|\/)migrations\//.test(file)) continue;
    const dir = path.posix.dirname(file);
    (byDir.get(dir) ?? byDir.set(dir, []).get(dir)).push(file);
  }
  return [...byDir.entries()].sort().map(([dir, listed]) => {
    const dirFiles = fullMode
      ? listed.sort()
      : walkFiles(rootDir, [dir]).filter((f) => f.endsWith(".sql"));
    return dirFiles.map((file) => ({
      file,
      content: readFileSync(path.join(rootDir, file), "utf8"),
    }));
  });
}

function scanFileRules(rel, source, enabledRules) {
  if (rel.endsWith(".go")) return runGoRules(rel, source, enabledRules);
  if (rel.endsWith(".yml") || rel.endsWith(".yaml")) {
    return runCiRules(rel, source, enabledRules);
  }
  return [
    ...runNodeDesktopRules(rel, source, enabledRules),
    ...runWebRules(rel, source, enabledRules),
  ];
}

export function runScan(options = {}) {
  const started = performance.now();
  const rootDir = options.root ?? DEFAULT_ROOT;
  const enabledRules = selectRules(options.rules);
  const minRank = SEVERITY_RANK[options.severity ?? "warn"];
  const mode = options.base ? "diff" : options.paths ? "paths" : "full";
  const diff = options.base
    ? resolveDiffFiles(rootDir, options.base, options.gitExec)
    : null;
  const files = diff ? diff.changed : walkFiles(rootDir, options.paths);
  const addedFiles = diff?.added ?? new Set();
  const rawFindings = [];
  const sqlFiles = [];
  for (const file of files) {
    const rel = toPosix(file);
    if (rel.endsWith(".sql")) {
      sqlFiles.push(rel);
      continue;
    }
    if (isTestPath(rel)) continue;
    if (/\.ya?ml$/.test(rel) && !rel.startsWith(".github/")) continue;
    try {
      const source = readFileSync(path.join(rootDir, rel), "utf8");
      rawFindings.push(...scanFileRules(rel, source, enabledRules));
    } catch {
      continue;
    }
  }
  if (sqlFiles.length > 0) {
    const pgOpts = mode === "diff" ? { scopeFiles: sqlFiles, addedFiles } : {};
    for (const grp of loadMigrationGroups(rootDir, sqlFiles, mode === "full")) {
      rawFindings.push(...runPostgresRules(grp, enabledRules, pgOpts));
    }
  }
  const findings = rawFindings
    .filter((item) => SEVERITY_RANK[item.severity] >= minRank)
    .sort(
      (a, b) =>
        a.file.localeCompare(b.file) ||
        a.line - b.line ||
        a.ruleId.localeCompare(b.ruleId),
    );
  const summary = { error: 0, warn: 0, info: 0 };
  for (const item of findings) summary[item.severity] += 1;
  return {
    version: 1,
    mode,
    base: options.base ?? null,
    scannedFiles: files.length,
    durationMs: Math.round(performance.now() - started),
    summary,
    findings,
  };
}

export function formatTextReport(report) {
  const header = `perf-scan (${report.mode}): scanned ${report.scannedFiles} files in ${report.durationMs}ms — ${report.summary.error} error(s), ${report.summary.warn} warn(s), ${report.summary.info} info`;
  const rows = report.findings.map(
    (f) =>
      `  [${f.severity.toUpperCase()}] ${f.ruleId} ${f.file}:${f.line} — ${f.message}`,
  );
  return [header, ...rows].join("\n");
}

function shouldFail(summary, failOn) {
  if (failOn === "none") return false;
  if (failOn === "warn") return summary.error > 0 || summary.warn > 0;
  return summary.error > 0;
}

const USAGE =
  "Usage: perf-scan.mjs [--base <ref> | --paths <csv>] [--rules <csv>] [--severity error|warn|info] [--fail-on error|warn|none] [--json] [--list-rules]";

function main(argv) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (error) {
    console.error(error.message);
    return 2;
  }
  if (opts.help) return (console.log(USAGE), 0);
  if (opts.listRules) {
    const out = opts.json
      ? JSON.stringify(ALL_RULES, null, 2)
      : ALL_RULES.map(
          (r) => `${r.id} [${r.domain}/${r.severity}] — ${r.description}`,
        ).join("\n");
    return (console.log(out), 0);
  }
  try {
    const report = runScan(opts);
    console.log(
      opts.json ? JSON.stringify(report, null, 2) : formatTextReport(report),
    );
    return shouldFail(report.summary, opts.failOn) ? 1 : 0;
  } catch (error) {
    console.error(error.message);
    return 2;
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  process.exitCode = main(process.argv.slice(2));
}
