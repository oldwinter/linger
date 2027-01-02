#!/usr/bin/env node
// Cross-platform pilot runner for Oxlint, ast-grep, and Knip on apps/web,
// with optional side-by-side ESLint baseline comparison (--include-eslint or
// --tool eslint) and reproducible wall-clock + kernel peak RSS benchmarking.

import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";

import { planShards } from "../lint-web.mjs";
import { runMeasuredProcess, summarizeNumbers } from "./process-metrics.mjs";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(SCRIPT_DIR, "../..");
export const WEB_DIR = path.join(REPO_ROOT, "apps/web");
export const PILOT_CONFIGS = Object.freeze({
  oxlint: path.join(SCRIPT_DIR, "web-oxlint.json"),
  astGrep: path.join(SCRIPT_DIR, "sgconfig.yml"),
  knip: path.join(SCRIPT_DIR, "web-knip.json"),
  eslintScript: path.join(REPO_ROOT, "scripts/lint-web.mjs"),
});

const VALID_TOOLS = new Set(["all", "oxlint", "ast-grep", "knip", "eslint"]);
const CODE_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
]);
const KNIP_EXTENSIONS = new Set([...CODE_EXTENSIONS, ".css"]);
const SKIPPED_DIRS = new Set(["node_modules", "dist", "coverage", ".git"]);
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

const USAGE =
  "Usage: node scripts/toolchain-pilot/run-web-pilot.mjs " +
  "[--tool all|oxlint|ast-grep|knip|eslint] [--benchmark] [--runs <n>] " +
  "[--threads <n>] [--include-eslint] [--eslint-concurrency <n>] " +
  "[--target <path>] [--json] [--help]\n";

export function parseCliArgs(argv) {
  const opts = {
    tool: "all",
    benchmark: false,
    runs: null,
    threads: 2,
    includeEslint: false,
    eslintConcurrency: 2,
    target: null,
    json: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const nextValue = () => {
      if (i + 1 >= argv.length) throw new Error(`${arg} requires a value`);
      i += 1;
      return argv[i];
    };
    const parsePositiveInt = (raw, flag) => {
      if (!/^[1-9]\d*$/.test(raw)) {
        throw new Error(`${flag} must be a positive integer (got "${raw}")`);
      }
      return Number.parseInt(raw, 10);
    };
    if (arg === "--tool") {
      const value = nextValue();
      if (!VALID_TOOLS.has(value)) {
        throw new Error(
          `Invalid --tool "${value}": expected one of ${[...VALID_TOOLS].join(", ")}`,
        );
      }
      opts.tool = value;
    } else if (arg === "--benchmark") opts.benchmark = true;
    else if (arg === "--runs") opts.runs = parsePositiveInt(nextValue(), arg);
    else if (arg === "--threads")
      opts.threads = parsePositiveInt(nextValue(), arg);
    else if (arg === "--include-eslint") opts.includeEslint = true;
    else if (arg === "--eslint-concurrency")
      opts.eslintConcurrency = parsePositiveInt(nextValue(), arg);
    else if (arg === "--target") opts.target = path.resolve(nextValue());
    else if (arg === "--json") opts.json = true;
    else if (arg === "--help" || arg === "-h") opts.help = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  opts.runs = opts.runs ?? (opts.benchmark ? 2 : 1);
  return opts;
}

function resolvePackageDir(webDir, packageName) {
  const directDir = path.join(
    webDir,
    "node_modules",
    ...packageName.split("/"),
  );
  if (fs.existsSync(path.join(directDir, "package.json"))) {
    return fs.realpathSync(directDir);
  }
  const req = createRequire(path.join(webDir, "package.json"));
  return path.dirname(req.resolve(`${packageName}/package.json`));
}

export function resolveWebToolBinaries(webDir = WEB_DIR) {
  const oxlintDir = resolvePackageDir(webDir, "oxlint");
  const knipDir = resolvePackageDir(webDir, "knip");
  const astGrepDir = resolvePackageDir(webDir, "@ast-grep/cli");
  const nativeName = process.platform === "win32" ? "ast-grep.exe" : "ast-grep";
  const nativeBin = path.join(astGrepDir, nativeName);
  let astGrepCommand = nativeBin;
  let astGrepPrefixArgs = [];
  if (!fs.existsSync(nativeBin)) {
    const req = createRequire(path.join(astGrepDir, "package.json"));
    const resolved = req("./postinstall.js").resolveBinaryPath?.();
    if (resolved && fs.existsSync(resolved)) {
      astGrepCommand = resolved;
    } else {
      astGrepCommand = process.execPath;
      astGrepPrefixArgs = [path.join(astGrepDir, "ast-grep")];
    }
  }
  return {
    oxlintScript: path.join(oxlintDir, "bin", "oxlint"),
    knipScript: path.join(knipDir, "bin", "knip.js"),
    astGrepCommand,
    astGrepPrefixArgs,
  };
}

export function countMatchingFiles(targetPaths, extensions = CODE_EXTENSIONS) {
  let count = 0;
  const walk = (entryPath) => {
    let stat;
    try {
      stat = fs.lstatSync(entryPath);
    } catch {
      return;
    }
    if (stat.isSymbolicLink()) return;
    if (stat.isFile()) {
      if (extensions.has(path.extname(entryPath).toLowerCase())) count += 1;
      return;
    }
    if (!stat.isDirectory()) return;
    for (const child of fs.readdirSync(entryPath, { withFileTypes: true })) {
      if (child.isDirectory() && SKIPPED_DIRS.has(child.name)) continue;
      walk(path.join(entryPath, child.name));
    }
  };
  for (const target of targetPaths) walk(target);
  return count;
}

function buildSample(proc, extra) {
  return {
    exitCode: proc.exitCode,
    durationMs: proc.durationMs,
    peakRssMiB: proc.peakRssMiB,
    peakSelfRssMiB: proc.peakSelfRssMiB,
    peakCommitMiB: proc.peakCommitMiB,
    memoryMethod: proc.memoryMethod,
    ...extra,
  };
}

function parseOxlintOutput(stdout) {
  const data = JSON.parse(stdout.trim());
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

function parseAstGrepOutput(stdout, scannedFiles) {
  const items = stdout.trim() ? JSON.parse(stdout.trim()) : [];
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

function parseKnipOutput(stdout, scannedFiles) {
  const data = JSON.parse(stdout.trim());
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

async function runOxlintOnce(opts, bins) {
  const targetDir = opts.target ?? path.join(WEB_DIR, "src");
  const proc = await runMeasuredProcess(
    process.execPath,
    [
      bins.oxlintScript,
      "-c",
      PILOT_CONFIGS.oxlint,
      `--threads=${opts.threads}`,
      "--format",
      "json",
      targetDir,
    ],
    { cwd: REPO_ROOT, measureMemory: opts.benchmark },
  );
  return buildSample(proc, parseOxlintOutput(proc.stdout));
}

async function runAstGrepOnce(opts, bins) {
  const targets = opts.target
    ? [opts.target]
    : [path.join(WEB_DIR, "src"), path.join(WEB_DIR, "e2e")];
  const scannedFiles = countMatchingFiles(targets, CODE_EXTENSIONS);
  const proc = await runMeasuredProcess(
    bins.astGrepCommand,
    [
      ...bins.astGrepPrefixArgs,
      "scan",
      "-c",
      PILOT_CONFIGS.astGrep,
      "--json=compact",
      ...targets,
    ],
    { cwd: REPO_ROOT, measureMemory: opts.benchmark },
  );
  return buildSample(proc, parseAstGrepOutput(proc.stdout, scannedFiles));
}

async function runKnipOnce(opts, bins) {
  const targetDir = opts.target ?? WEB_DIR;
  const scannedFiles = countMatchingFiles(
    ["src", "e2e", "scripts"].map((sub) => path.join(targetDir, sub)),
    KNIP_EXTENSIONS,
  );
  const proc = await runMeasuredProcess(
    process.execPath,
    [
      bins.knipScript,
      "--directory",
      targetDir,
      "--config",
      PILOT_CONFIGS.knip,
      "--reporter",
      "json",
      "--no-exit-code",
    ],
    { cwd: REPO_ROOT, measureMemory: opts.benchmark },
  );
  return buildSample(proc, parseKnipOutput(proc.stdout, scannedFiles));
}

async function runEslintOnce(opts) {
  const shards = planShards(WEB_DIR);
  const scannedFiles = shards.reduce((sum, shard) => sum + shard.fileCount, 0);
  const baseNodeOpts = process.env.NODE_OPTIONS?.trim();
  const nodeOptions = baseNodeOpts?.includes("--max-old-space-size")
    ? baseNodeOpts
    : [baseNodeOpts, "--max-old-space-size=6144"].filter(Boolean).join(" ");
  const proc = await runMeasuredProcess(
    process.execPath,
    [PILOT_CONFIGS.eslintScript, "--max-warnings=0"],
    {
      cwd: WEB_DIR,
      env: {
        ...process.env,
        NODE_OPTIONS: nodeOptions,
        WEB_LINT_CONCURRENCY: String(opts.eslintConcurrency),
      },
      measureMemory: opts.benchmark,
    },
  );
  const clean = proc.exitCode === 0;
  return buildSample(proc, {
    scannedFiles,
    scannedFilesSource: "lint-web-planShards-total",
    findingsTotal: clean ? 0 : null,
    errors: clean ? 0 : null,
    warnings: clean ? 0 : null,
    details: {
      shardCount: shards.length,
      concurrency: opts.eslintConcurrency,
      nodeOptions,
    },
  });
}

export async function runPilot(opts) {
  const bins = resolveWebToolBinaries(WEB_DIR);
  const runners = {
    oxlint: () => runOxlintOnce(opts, bins),
    "ast-grep": () => runAstGrepOnce(opts, bins),
    knip: () => runKnipOnce(opts, bins),
    eslint: () => runEslintOnce(opts),
  };
  const selected =
    opts.tool === "all"
      ? [
          "oxlint",
          "ast-grep",
          "knip",
          ...(opts.includeEslint ? ["eslint"] : []),
        ]
      : [opts.tool];
  const results = [];
  for (const name of selected) {
    const runs = [];
    for (let i = 0; i < opts.runs; i += 1) {
      runs.push({ runIndex: i + 1, ...(await runners[name]()) });
    }
    const last = runs[runs.length - 1];
    results.push({
      tool: name,
      runs,
      durationMs: summarizeNumbers(runs.map((r) => r.durationMs)),
      peakRssMiB: summarizeNumbers(runs.map((r) => r.peakRssMiB)),
      peakCommitMiB: summarizeNumbers(runs.map((r) => r.peakCommitMiB)),
      scannedFiles: last.scannedFiles,
      scannedFilesSource: last.scannedFilesSource,
      findingsTotal: last.findingsTotal,
      errors: last.errors,
      warnings: last.warnings,
      memoryMethod: last.memoryMethod,
      details: last.details,
    });
  }
  return {
    schemaVersion: 1,
    timestamp: new Date().toISOString(),
    environment: {
      platform: process.platform,
      arch: process.arch,
      nodeVersion: process.version,
      cpuModel: os.cpus()[0]?.model?.trim() ?? "unknown",
      logicalCpus: os.cpus().length,
      totalMemoryGiB: Math.round((os.totalmem() / 1024 ** 3) * 10) / 10,
      threads: opts.threads,
      benchmark: opts.benchmark,
      runsPerTool: opts.runs,
    },
    results,
  };
}

export function formatHumanReport(report) {
  const env = report.environment;
  const lines = [
    `Web Toolchain Pilot (${env.platform}/${env.arch}, Node ${env.nodeVersion}, ${env.logicalCpus} CPUs, ${env.totalMemoryGiB} GiB RAM)`,
    `Mode: ${env.benchmark ? "benchmark" : "single-pass"}, runs=${env.runsPerTool}, oxlint threads=${env.threads}`,
    "",
  ];
  for (const entry of report.results) {
    const dur = entry.durationMs;
    const rss = entry.peakRssMiB;
    const commit = entry.peakCommitMiB;
    const perRun = entry.runs.map((r) => `${r.durationMs}ms`).join(", ");
    const rssText =
      rss.median !== null
        ? `peakRss=${rss.median} MiB (max ${rss.max} MiB)`
        : "peakRss=n/a";
    const commitText =
      commit.median !== null ? `, peakCommit=${commit.median} MiB` : "";
    lines.push(
      `- ${entry.tool}: median=${dur.median}ms mean=${dur.mean}ms [${perRun}] | ${rssText}${commitText} | files=${entry.scannedFiles ?? "n/a"} (${entry.scannedFilesSource}) | findings=${entry.findingsTotal ?? "n/a"} (errors=${entry.errors ?? "n/a"}, warnings=${entry.warnings ?? "n/a"})`,
    );
    lines.push(`  memoryMethod: ${entry.memoryMethod}`);
  }
  return `${lines.join("\n")}\n`;
}

export async function runCli(
  argv = process.argv.slice(2),
  io = { stdout: process.stdout, stderr: process.stderr },
) {
  let opts;
  try {
    opts = parseCliArgs(argv);
  } catch (error) {
    io.stderr.write(
      `${error instanceof Error ? error.message : String(error)}\n${USAGE}`,
    );
    return 2;
  }
  if (opts.help) {
    io.stdout.write(USAGE);
    return 0;
  }
  try {
    const report = await runPilot(opts);
    io.stdout.write(
      opts.json
        ? `${JSON.stringify(report, null, 2)}\n`
        : formatHumanReport(report),
    );
    return 0;
  } catch (error) {
    io.stderr.write(
      `run-web-pilot: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    return 1;
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  runCli().then((code) => {
    process.exitCode = code;
  });
}
