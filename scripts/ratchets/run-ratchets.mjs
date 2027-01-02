#!/usr/bin/env node
// Unified zero-dependency runner for one-way code-health & diff anti-slop ratchets.
// Orchestrates:
//   1. scripts/file-size-ratchet.mjs
//   2. scripts/ratchets/sync-io-ratchet.mjs
//   3. scripts/ratchets/vague-names-ratchet.mjs
//   4. scripts/ratchets/code-health-ratchet.mjs
//   5. scripts/ratchets/diff-guards.mjs (when --base <ref> is provided)
//   6. .agents/skills/linger-perf-audit/scripts/perf-scan.mjs (when --base <ref> is provided)

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  checkFileSizeRatchet,
  countLines,
  DEFAULT_BASELINE_PATH as FILE_SIZE_DEFAULT_BASELINE,
  discoverCandidateFiles,
  EXEMPT_DIR_PREFIXES,
  EXEMPT_DIR_SEGMENTS,
  EXEMPT_FILE_PATTERN,
  formatCheckReport as formatFileSizeCheck,
  formatUpdateReport as formatFileSizeUpdate,
  hasGeneratedHeader,
  isTargetSourcePath,
  pruneFileSizeBaseline,
  resolveTouchedFiles,
  SCAN_ROOTS,
} from "../file-size-ratchet.mjs";
import {
  checkCodeHealthRatchet,
  DEFAULT_BASELINE_PATH as CODE_HEALTH_DEFAULT_BASELINE,
  formatCheckReport as formatCodeHealthCheck,
  formatUpdateReport as formatCodeHealthUpdate,
  pruneCodeHealthBaseline,
} from "./code-health-ratchet.mjs";
import { checkDiffGuards, formatDiffGuardsReport } from "./diff-guards.mjs";
import {
  checkSyncIoRatchet,
  DEFAULT_BASELINE_PATH as SYNC_IO_DEFAULT_BASELINE,
  EXTRA_EXEMPT_FILE_PATTERN,
  formatCheckReport as formatSyncIoCheck,
  formatUpdateReport as formatSyncIoUpdate,
  JS_SOURCE_EXTENSIONS,
  pruneSyncIoBaseline,
} from "./sync-io-ratchet.mjs";
import {
  checkVagueNamesRatchet,
  DEFAULT_BASELINE_PATH as VAGUE_NAMES_DEFAULT_BASELINE,
  formatCheckReport as formatVagueNamesCheck,
  formatUpdateReport as formatVagueNamesUpdate,
  pruneVagueNamesBaseline,
} from "./vague-names-ratchet.mjs";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_REPO_ROOT = path.resolve(SCRIPT_DIR, "../..");
const PERF_SCAN_REL_PATH =
  ".agents/skills/linger-perf-audit/scripts/perf-scan.mjs";
const ALL_SOURCE_EXTS = new Set([".go", ...JS_SOURCE_EXTENSIONS]);
const errMsg = (e) => (e instanceof Error ? e.message : String(e));

function isSnapshotCandidate(relPath) {
  const parts = relPath.split("/");
  if (parts.length < 2 || !SCAN_ROOTS.includes(parts[0])) return false;
  if (!ALL_SOURCE_EXTS.has(path.posix.extname(relPath))) return false;
  return (
    !EXEMPT_DIR_PREFIXES.some((prefix) => relPath.startsWith(prefix)) &&
    !parts.slice(1, -1).some((seg) => EXEMPT_DIR_SEGMENTS.has(seg)) &&
    !EXEMPT_FILE_PATTERN.test(relPath) &&
    !EXTRA_EXEMPT_FILE_PATTERN.test(relPath)
  );
}

/**
 * Single-pass production file snapshot shared across all 4 repo-wide ratchets
 * so the runner reads the ~7,100 source files from disk only once.
 */
export function buildProductionSnapshot(rootDir, opts = {}) {
  const rootReal = fs.realpathSync(rootDir);
  const isInsideRoot = (candidateReal) =>
    candidateReal === rootReal ||
    candidateReal.startsWith(
      rootReal.endsWith(path.sep) ? rootReal : `${rootReal}${path.sep}`,
    );
  const presentRoots = [];
  const verifiedDirs = new Set();
  for (const scanRoot of SCAN_ROOTS) {
    const abs = path.join(rootDir, scanRoot);
    try {
      const st = fs.lstatSync(abs);
      if (!st.isSymbolicLink() && st.isDirectory()) {
        presentRoots.push(scanRoot);
        verifiedDirs.add(scanRoot);
      }
    } catch {
      // Missing scan root handled by discoverCandidateFiles.
    }
  }
  const candidates = discoverCandidateFiles(rootDir, opts);
  const files = new Map();
  const fileSizeLines = new Map();
  let exemptGeneratedCount = 0;

  for (const relPath of candidates) {
    if (!isSnapshotCandidate(relPath)) continue;
    const parts = relPath.split("/");
    let missingDir = false;
    for (let i = 1; i < parts.length; i += 1) {
      const dirRel = parts.slice(0, i).join("/");
      if (verifiedDirs.has(dirRel)) continue;
      const dirAbs = path.join(rootDir, dirRel);
      let dst;
      try {
        dst = fs.lstatSync(dirAbs);
      } catch (err) {
        if (err?.code === "ENOENT") {
          missingDir = true;
          break;
        }
        throw err;
      }
      if (dst.isSymbolicLink()) {
        throw new Error(`Symlink directory ancestor rejected: ${dirRel}`);
      }
      if (!dst.isDirectory()) {
        missingDir = true;
        break;
      }
      if (!isInsideRoot(fs.realpathSync(dirAbs))) {
        throw new Error(`Directory escapes repository root: ${dirRel}`);
      }
      verifiedDirs.add(dirRel);
    }
    if (missingDir) continue;
    const absPath = path.join(rootDir, relPath);
    let st;
    try {
      st = fs.lstatSync(absPath);
    } catch {
      continue;
    }
    if (st.isSymbolicLink() || !st.isFile()) continue;
    const content = fs.readFileSync(absPath, "utf8");
    if (hasGeneratedHeader(content)) {
      if (isTargetSourcePath(relPath)) exemptGeneratedCount += 1;
      continue;
    }
    files.set(relPath, { content });
    if (isTargetSourcePath(relPath)) {
      fileSizeLines.set(relPath, countLines(content));
    }
  }

  return {
    files,
    fileSizeScan: {
      files: fileSizeLines,
      scannedCount: fileSizeLines.size,
      exemptGeneratedCount,
      presentRoots,
    },
  };
}

export function runPerfScan(rootDir, baseRef, opts = {}) {
  const candidateInRoot = path.join(rootDir, PERF_SCAN_REL_PATH);
  const scriptPath =
    opts.perfScanPath ??
    (fs.existsSync(candidateInRoot)
      ? candidateInRoot
      : path.join(DEFAULT_REPO_ROOT, PERF_SCAN_REL_PATH));

  const proc = spawnSync(
    process.execPath,
    [
      scriptPath,
      "--base",
      baseRef,
      "--root",
      rootDir,
      "--severity",
      "warn",
      "--fail-on",
      "error",
      "--json",
    ],
    {
      cwd: rootDir,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    },
  );

  if (proc.error) {
    return {
      ok: false,
      exitCode: 2,
      error: `Failed to spawn perf-scan: ${errMsg(proc.error)}`,
      scannedFiles: 0,
      summary: { error: 1, warn: 0, info: 0 },
      findings: [],
    };
  }

  let parsed;
  try {
    parsed = proc.stdout.trim() ? JSON.parse(proc.stdout) : null;
  } catch (err) {
    return {
      ok: false,
      exitCode: proc.status ?? 2,
      error: `perf-scan returned invalid JSON (exit ${String(proc.status)}): ${errMsg(err)}`,
      stderr: proc.stderr.trim(),
      scannedFiles: 0,
      summary: { error: 1, warn: 0, info: 0 },
      findings: [],
    };
  }

  if (proc.status !== 0 && proc.status !== 1) {
    return {
      ok: false,
      exitCode: proc.status ?? 2,
      error:
        proc.stderr.trim() ||
        `perf-scan exited with unexpected status ${String(proc.status)}`,
      scannedFiles: parsed?.scannedFiles ?? 0,
      summary: parsed?.summary ?? { error: 1, warn: 0, info: 0 },
      findings: parsed?.findings ?? [],
    };
  }

  return {
    ok: proc.status === 0,
    exitCode: proc.status,
    scannedFiles: parsed?.scannedFiles ?? 0,
    durationMs: parsed?.durationMs ?? 0,
    summary: parsed?.summary ?? { error: 0, warn: 0, info: 0 },
    findings: parsed?.findings ?? [],
  };
}

function formatPerfScanReport(result) {
  if (result.error) {
    return `perf-scan: ERROR (${result.error})\n`;
  }
  const status = result.ok ? "PASS" : "FAIL";
  const header = `perf-scan: ${status} (${result.scannedFiles} changed files scanned; errors=${result.summary.error}, warnings=${result.summary.warn})\n`;
  if (!result.findings || result.findings.length === 0) return header;
  const rows = result.findings.map(
    (f) =>
      `  - [${String(f.severity).toUpperCase()}] ${f.ruleId} ${f.file}:${f.line} — ${f.message}`,
  );
  return `${header}${rows.join("\n")}\n`;
}

function resolveBaselinePath(rootDir, defaultPath, explicitPath) {
  if (explicitPath) return explicitPath;
  const relFromDefaultRepo = path.relative(DEFAULT_REPO_ROOT, defaultPath);
  return path.join(rootDir, relFromDefaultRepo);
}

export function runRatchets(opts = {}) {
  const started = performance.now();
  const mode = opts.mode ?? "check";
  const strictAll = Boolean(opts.strictAll);
  const rootDir = path.resolve(opts.rootDir ?? DEFAULT_REPO_ROOT);
  const baselines = opts.baselines ?? {};

  // Fail closed upfront when --base <ref> cannot be resolved in check mode.
  let touchedInfo = null;
  if (mode === "check" && opts.base) {
    touchedInfo = resolveTouchedFiles(rootDir, opts.base, {
      head: opts.head ?? null,
      gitExec: opts.gitExec ?? null,
    });
  }
  const touchedFiles =
    mode === "check" && touchedInfo && !strictAll
      ? touchedInfo.touchedFiles
      : null;
  const scopeMode = touchedFiles ? "pr-touched" : "all";

  const snapshot = buildProductionSnapshot(rootDir, {
    scanMode: opts.scanMode,
  });

  const checks = [];
  const runStep = (id, fn) => {
    const t0 = performance.now();
    try {
      const { ok, result, report, skipped = false } = fn();
      checks.push({
        id,
        ok,
        skipped,
        durationMs: Math.round(performance.now() - t0),
        report,
        result,
      });
    } catch (err) {
      checks.push({
        id,
        ok: false,
        skipped: false,
        durationMs: Math.round(performance.now() - t0),
        report: `${id}: ERROR (${errMsg(err)})\n`,
        error: errMsg(err),
      });
    }
  };

  const fileSizeBaseline = resolveBaselinePath(
    rootDir,
    FILE_SIZE_DEFAULT_BASELINE,
    baselines.fileSize,
  );
  const syncIoBaseline = resolveBaselinePath(
    rootDir,
    SYNC_IO_DEFAULT_BASELINE,
    baselines.syncIo,
  );
  const vagueNamesBaseline = resolveBaselinePath(
    rootDir,
    VAGUE_NAMES_DEFAULT_BASELINE,
    baselines.vagueNames,
  );
  const codeHealthBaseline = resolveBaselinePath(
    rootDir,
    CODE_HEALTH_DEFAULT_BASELINE,
    baselines.codeHealth,
  );

  if (mode === "prune") {
    runStep("file-size-ratchet", () => {
      const result = pruneFileSizeBaseline({
        rootDir,
        baselinePath: fileSizeBaseline,
        scan: snapshot.fileSizeScan,
      });
      return {
        ok: result.ok,
        result,
        report: formatFileSizeUpdate(result, "prune"),
      };
    });
    runStep("sync-io-ratchet", () => {
      const result = pruneSyncIoBaseline({
        rootDir,
        baselinePath: syncIoBaseline,
        snapshot,
      });
      return {
        ok: result.ok,
        result,
        report: formatSyncIoUpdate(result, "prune"),
      };
    });
    runStep("vague-names-ratchet", () => {
      const result = pruneVagueNamesBaseline({
        rootDir,
        baselinePath: vagueNamesBaseline,
        snapshot,
      });
      return {
        ok: result.ok,
        result,
        report: formatVagueNamesUpdate(result, "prune"),
      };
    });
    runStep("code-health-ratchet", () => {
      const result = pruneCodeHealthBaseline({
        rootDir,
        baselinePath: codeHealthBaseline,
        snapshot,
      });
      return {
        ok: result.ok,
        result,
        report: formatCodeHealthUpdate(result, "prune"),
      };
    });
  } else {
    const scopeOpts = {
      base: opts.base ?? null,
      mergeBase: touchedInfo?.mergeBase ?? null,
      strictAll,
      touchedFiles,
    };
    runStep("file-size-ratchet", () => {
      const result = checkFileSizeRatchet({
        rootDir,
        baselinePath: fileSizeBaseline,
        scan: snapshot.fileSizeScan,
        ...scopeOpts,
      });
      return { ok: result.ok, result, report: formatFileSizeCheck(result) };
    });
    runStep("sync-io-ratchet", () => {
      const result = checkSyncIoRatchet({
        rootDir,
        baselinePath: syncIoBaseline,
        snapshot,
        ...scopeOpts,
      });
      return { ok: result.ok, result, report: formatSyncIoCheck(result) };
    });
    runStep("vague-names-ratchet", () => {
      const result = checkVagueNamesRatchet({
        rootDir,
        baselinePath: vagueNamesBaseline,
        snapshot,
        ...scopeOpts,
      });
      return { ok: result.ok, result, report: formatVagueNamesCheck(result) };
    });
    runStep("code-health-ratchet", () => {
      const result = checkCodeHealthRatchet({
        rootDir,
        baselinePath: codeHealthBaseline,
        snapshot,
        ...scopeOpts,
      });
      return { ok: result.ok, result, report: formatCodeHealthCheck(result) };
    });

    if (opts.base) {
      runStep("diff-guards", () => {
        const result = checkDiffGuards({
          rootDir,
          base: opts.base,
          head: opts.head ?? undefined,
          gitExec: opts.gitExec ?? undefined,
        });
        return {
          ok: result.ok,
          result,
          report: formatDiffGuardsReport(result),
        };
      });
      runStep("perf-scan", () => {
        const result = runPerfScan(rootDir, opts.base, {
          perfScanPath: opts.perfScanPath,
        });
        return { ok: result.ok, result, report: formatPerfScanReport(result) };
      });
    }
  }

  const ok = checks.every((c) => c.ok);
  const failedChecks = checks.filter((c) => !c.ok).map((c) => c.id);
  const warnings = checks.flatMap((check) =>
    Array.isArray(check.result?.warnings)
      ? check.result.warnings.map((warning) => ({
          ratchet: check.id,
          ...warning,
        }))
      : [],
  );
  return {
    ok,
    mode,
    scopeMode,
    strictAll,
    base: opts.base ?? null,
    mergeBase: touchedInfo?.mergeBase ?? null,
    touchedFileCount: touchedFiles ? touchedFiles.size : null,
    durationMs: Math.round(performance.now() - started),
    failedChecks,
    warningCount: warnings.length,
    warnings,
    checks,
  };
}

export function formatTextSummary(report) {
  const lines = report.checks.map((c) => c.report.trimEnd());
  const status = report.ok ? "PASS" : "FAIL";
  const suffix = report.base ? ` base=${report.base}` : "";
  const strictSuffix = report.strictAll ? " strict-all" : "";
  const warnSuffix =
    (report.warningCount ?? 0) > 0 ? `, warnings=${report.warningCount}` : "";
  lines.push(
    `ratchets (${report.mode}${suffix}${strictSuffix}): ${status} (${report.checks.length} checks in ${report.durationMs}ms, failed=${report.failedChecks.length}${warnSuffix})`,
  );
  return `${lines.join("\n")}\n`;
}

export function formatMarkdownSummary(report) {
  const warningCount = report.warningCount ?? 0;
  const status = report.ok ? "PASS" : "FAIL";
  const headingSuffix = warningCount > 0 ? ` — ${warningCount} warning(s)` : "";
  const lines = [
    `## Code Ratchets (${status}${headingSuffix})`,
    "",
    `- **Mode**: \`${report.mode}\`${report.base ? ` (\`--base ${report.base}\`)` : ""}${report.strictAll ? " (`--strict-all`)" : ""}`,
    `- **Scope**: \`${report.scopeMode ?? "all"}\`${report.touchedFileCount !== null && report.touchedFileCount !== undefined ? ` (${report.touchedFileCount} PR-touched file(s))` : ""}`,
    `- **Duration**: ${report.durationMs}ms`,
    "",
    "| Ratchet | Status | Warnings | Duration | Summary |",
    "| --- | --- | ---: | ---: | --- |",
  ];
  for (const check of report.checks) {
    const firstLine = (check.report ?? "")
      .trim()
      .split("\n")[0]
      .replaceAll("|", "\\|");
    const checkWarnCount = Array.isArray(check.result?.warnings)
      ? check.result.warnings.length
      : 0;
    const badge = check.ok ? (checkWarnCount > 0 ? "WARN" : "PASS") : "FAIL";
    lines.push(
      `| \`${check.id}\` | ${badge} | ${checkWarnCount} | ${check.durationMs}ms | ${firstLine} |`,
    );
  }
  const failing = report.checks.filter((c) => !c.ok);
  if (failing.length > 0) {
    lines.push("", "### Violations", "");
    for (const check of failing) {
      lines.push(
        `#### \`${check.id}\``,
        "",
        "```text",
        check.report.trim(),
        "```",
        "",
      );
    }
  }
  const warningChecks = report.checks.filter(
    (c) => Array.isArray(c.result?.warnings) && c.result.warnings.length > 0,
  );
  if (warningChecks.length > 0) {
    lines.push("", "### Non-Blocking Warnings (Untouched Baseline Drift)", "");
    for (const check of warningChecks) {
      const warnLines = (check.report ?? "")
        .split("\n")
        .filter((line) => line.includes("[WARN]"));
      if (warnLines.length === 0) continue;
      lines.push(
        `#### \`${check.id}\``,
        "",
        "```text",
        warnLines.join("\n"),
        "```",
        "",
      );
    }
  }
  lines.push("");
  return lines.join("\n");
}

const CLI_USAGE =
  "Usage: node scripts/ratchets/run-ratchets.mjs [--check | --prune] [--base <ref>] [--head <ref>] [--strict-all] [--root <dir>] [--summary-file <path>] [--json]\n";

export function parseCliArgs(argv) {
  const opts = {
    mode: "check",
    base: null,
    head: null,
    strictAll: false,
    rootDir: DEFAULT_REPO_ROOT,
    summaryFile: null,
    json: false,
    help: false,
  };
  let seenMode = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      const value = i + 1 < argv.length ? argv[i + 1] : "";
      if (!value || value.startsWith("-")) {
        throw new Error(`${arg} requires a value`);
      }
      i += 1;
      return value;
    };
    if (arg === "--check" || arg === "--prune") {
      const mode = arg.slice(2);
      if (seenMode !== null && seenMode !== mode) {
        throw new Error(`Cannot combine --${seenMode} and --${mode}`);
      }
      seenMode = mode;
      opts.mode = mode;
    } else if (arg === "--base") opts.base = next();
    else if (arg === "--head") opts.head = next();
    else if (arg === "--strict-all") opts.strictAll = true;
    else if (arg === "--root") opts.rootDir = path.resolve(next());
    else if (arg === "--summary-file") opts.summaryFile = path.resolve(next());
    else if (arg === "--json") opts.json = true;
    else if (arg === "--help" || arg === "-h") opts.help = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (opts.head && !opts.base) {
    throw new Error("--head requires --base");
  }
  if (opts.strictAll && opts.mode !== "check") {
    throw new Error("--strict-all requires --check");
  }
  return opts;
}

export function runCli(
  argv = process.argv.slice(2),
  io = { stdout: process.stdout, stderr: process.stderr },
) {
  let stage = "parse";
  try {
    const opts = parseCliArgs(argv);
    if (opts.help) return (io.stdout.write(CLI_USAGE), 0);
    stage = "run";
    const report = runRatchets(opts);
    if (opts.summaryFile) {
      fs.appendFileSync(
        opts.summaryFile,
        formatMarkdownSummary(report),
        "utf8",
      );
    }
    const out = opts.json
      ? `${JSON.stringify(report, null, 2)}\n`
      : formatTextSummary(report);
    (opts.json || report.ok ? io.stdout : io.stderr).write(out);
    return report.ok ? 0 : 1;
  } catch (err) {
    io.stderr.write(`run-ratchets: ${errMsg(err)}\n`);
    return stage === "parse" ? 2 : 1;
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  process.exitCode = runCli();
}
