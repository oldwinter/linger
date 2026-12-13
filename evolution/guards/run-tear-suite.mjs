#!/usr/bin/env node
// Zero-dependency recursive Tear formal model discovery, inventory ratchet,
// and scorecard-compatible runner for LingerX (#1058).

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const GUARD_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = path.resolve(GUARD_DIR, "../..");
const DEFAULT_BASELINE_PATH = path.join(GUARD_DIR, "ratchet-baselines.json");

const SKIP_DIRS = new Set([
  ".git",
  ".cache",
  ".contracts-build",
  ".e2e",
  ".linger-runtime",
  ".local",
  ".next",
  ".pnpm-store",
  ".simplexai-runtime",
  ".teamhub",
  ".turbo",
  ".worktrees",
  "build",
  "coverage",
  "dist",
  "node_modules",
  "out",
  "playwright-report",
  "target",
  "test-results",
  "vendor",
]);

const TEAR_FILE_RE = /\.(?:tear\.tsx?|system\.ts)$/;

/**
 * Recursively discovers every Tear formal model test file across the entire
 * repository regardless of directory nesting depth (#1058).
 */
export function discoverTearModels(repoRoot = DEFAULT_REPO_ROOT) {
  const results = [];
  const walk = (absDir) => {
    let entries;
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const absPath = path.join(absDir, entry.name);
      if (entry.isDirectory()) {
        walk(absPath);
      } else if (TEAR_FILE_RE.test(entry.name)) {
        const relPath = path
          .relative(repoRoot, absPath)
          .split(path.sep)
          .join("/");
        results.push(relPath);
      }
    }
  };
  walk(repoRoot);
  return results.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * Monotonic floor ratchet ensuring formal Tear models are never silently
 * deleted or emptied without explicit review.
 */
export function checkTearModelInventory(
  repoRoot = DEFAULT_REPO_ROOT,
  baseline = JSON.parse(fs.readFileSync(DEFAULT_BASELINE_PATH, "utf8")),
) {
  const discovered = discoverTearModels(repoRoot);
  const minCount = baseline.tear_model_min_count ?? 0;
  const violations = [];
  const ratchetUpCandidates = [];

  if (discovered.length < minCount) {
    violations.push(
      `[tear-model-inventory] Discovered ${discovered.length} Tear model(s), below monotonic floor ${minCount}. Formal verification coverage must not regress silently (#1058).`,
    );
  } else if (discovered.length > minCount) {
    ratchetUpCandidates.push({
      guard: "tear-model-inventory",
      baseline: minCount,
      actual: discovered.length,
    });
  }

  for (const relPath of discovered) {
    const content = fs.readFileSync(path.join(repoRoot, relPath), "utf8");
    if (!content.includes("@anomaly/tear")) {
      violations.push(
        `[tear-model-inventory] ${relPath} does not import @anomaly/tear; verify it is a valid Tear model.`,
      );
    }
  }

  return {
    id: "tear-model-inventory",
    ok: violations.length === 0,
    measured: {
      count: discovered.length,
      minCount,
      models: discovered,
    },
    violations,
    ratchetUpCandidates,
  };
}

function stripTsComments(source) {
  let out = "";
  for (let i = 0; i < source.length; ) {
    const ch = source[i];
    const next = i + 1 < source.length ? source[i + 1] : "";
    if (ch === '"' || ch === "'" || ch === "`") {
      out += ch;
      i += 1;
      while (i < source.length) {
        const cur = source[i];
        out += cur;
        if (cur === "\\" && i + 1 < source.length) {
          i += 1;
          out += source[i];
          i += 1;
          continue;
        }
        i += 1;
        if (cur === ch) break;
      }
      continue;
    }
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < source.length && source[i] !== "\n") {
        out += " ";
        i += 1;
      }
      continue;
    }
    if (ch === "/" && next === "*") {
      out += "  ";
      i += 2;
      while (i < source.length) {
        if (
          source[i] === "*" &&
          i + 1 < source.length &&
          source[i + 1] === "/"
        ) {
          out += "  ";
          i += 2;
          break;
        }
        out += source[i] === "\n" ? "\n" : " ";
        i += 1;
      }
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/**
 * Guard 9 (Monotonic subset ceiling): Prevents new Tear formal model failures
 * from being silently masked with `knownBug("...")` annotations.
 */
export function checkTearKnownBugCeiling(
  repoRoot = DEFAULT_REPO_ROOT,
  baseline = JSON.parse(fs.readFileSync(DEFAULT_BASELINE_PATH, "utf8")),
) {
  const discovered = discoverTearModels(repoRoot);
  const allowedByFile = baseline.tear_known_bug_sites ?? {};
  const measured = {};
  const violations = [];
  const ratchetDownCandidates = [];

  for (const relPath of discovered) {
    const stripped = stripTsComments(
      fs.readFileSync(path.join(repoRoot, relPath), "utf8"),
    );
    const bugs = [
      ...new Set(
        [...stripped.matchAll(/\bknownBug\s*\(\s*["'`]([^"'`]+)["'`]/g)].map(
          (m) => m[1],
        ),
      ),
    ].sort();
    if (bugs.length > 0) {
      measured[relPath] = bugs;
    }
    const allowed = new Set(allowedByFile[relPath] ?? []);
    const unexpected = bugs.filter((bug) => !allowed.has(bug));
    if (unexpected.length > 0) {
      violations.push(
        `[tear-known-bug-ceiling] ${relPath} adds unlisted knownBug() mask(s): ${unexpected.join(", ")}. Fix the underlying formal invariant failure instead of masking it with knownBug().`,
      );
    }
  }

  for (const [relPath, allowedList] of Object.entries(allowedByFile)) {
    const cur = new Set(measured[relPath] ?? []);
    const retired = allowedList.filter((bug) => !cur.has(bug));
    if (retired.length > 0) {
      ratchetDownCandidates.push({
        guard: "tear-known-bug-ceiling",
        file: relPath,
        baseline: [...allowedList].sort(),
        actual: [...cur].sort(),
      });
    }
  }

  return {
    id: "tear-known-bug-ceiling",
    ok: violations.length === 0,
    measured,
    violations,
    ratchetDownCandidates,
  };
}

/**
 * Normalizes single-target or multi-target `tear test --json` output into the
 * canonical formal summary JSON consumed by `evolution/collect-scorecard.mjs --formal`.
 */
export function normalizeTearJsonToFormalSummary(
  tearReport,
  discoveredModels = [],
) {
  const rawEntries = Array.isArray(tearReport?.tests)
    ? tearReport.tests.map((entry) => ({
        id: entry.test ?? entry.report?.testId ?? "unknown",
        status: entry.status ?? entry.report?.status ?? "fail",
        report: entry.report ?? entry,
      }))
    : tearReport && typeof tearReport === "object" && tearReport.testId
      ? [
          {
            id: tearReport.testId,
            status: tearReport.status ?? tearReport.verdict ?? "fail",
            report: tearReport,
          },
        ]
      : [];

  const results = rawEntries.map((entry) => {
    const rep = entry.report ?? {};
    const failedRuns = Number(rep.failedRuns ?? 0);
    const passed = entry.status === "pass" && failedRuns === 0;
    const primaryFailure =
      rep.failure ?? (Array.isArray(rep.failures) ? rep.failures[0] : null);
    return {
      id: entry.id,
      target: rep.target ?? null,
      status: passed ? "pass" : "violated",
      passed,
      runs: Number(rep.runs ?? 0),
      failed_runs: failedRuns,
      masked: Boolean(rep.masked),
      masked_bugs:
        rep.maskedBugs && typeof rep.maskedBugs === "object"
          ? rep.maskedBugs
          : {},
      replay_token: primaryFailure?.replayToken ?? null,
      failure_name:
        primaryFailure?.kind?.name ?? primaryFailure?.origin?.operator ?? null,
      failure_message: primaryFailure?.kind?.message ?? null,
    };
  });

  const failedModels = results.filter((r) => !r.passed).length;
  const maskedModels = results.filter((r) => r.masked).length;

  return {
    schema_version: 1,
    runner: "evolution/guards/run-tear-suite.mjs",
    discovered_models:
      discoveredModels.length > 0 ? discoveredModels.length : results.length,
    executed_models: results.length,
    passed_models: results.length - failedModels,
    failed_models: failedModels,
    masked_models: maskedModels,
    tla_violations: failedModels,
    results,
  };
}

/**
 * Resolves how to invoke the Tear CLI cleanly across macOS, Linux, and Windows.
 * Prefers executing `@anomaly/tear/bin/tear.mjs` directly via `process.execPath`
 * so Windows does not hit Node's `EINVAL` restriction on spawning `.cmd` shims.
 */
export function resolveTearInvocation(
  repoRoot = DEFAULT_REPO_ROOT,
  platform = process.platform,
  execPath = process.execPath,
) {
  const pkgBinScript = path.join(
    repoRoot,
    "node_modules",
    "@anomaly",
    "tear",
    "bin",
    "tear.mjs",
  );
  if (fs.existsSync(pkgBinScript)) {
    return { command: execPath, prefixArgs: [pkgBinScript], shell: false };
  }

  const binName = platform === "win32" ? "tear.cmd" : "tear";
  const localBin = path.join(repoRoot, "node_modules", ".bin", binName);
  if (fs.existsSync(localBin)) {
    return { command: localBin, prefixArgs: [], shell: platform === "win32" };
  }
  return { command: binName, prefixArgs: [], shell: platform === "win32" };
}

export function parseArgs(argv) {
  const opts = {
    list: false,
    json: false,
    runs: 200,
    formalOut: null,
    repoRoot: DEFAULT_REPO_ROOT,
    targets: [],
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--") continue;
    if (arg === "--list") opts.list = true;
    else if (arg === "--json") opts.json = true;
    else if (arg === "--runs") {
      const next = argv[i + 1];
      opts.runs = next !== undefined && /^\d+$/.test(next) ? Number(next) : NaN;
      if (next !== undefined) i += 1;
    } else if (arg === "--formal-out" && argv[i + 1]) {
      opts.formalOut = argv[i + 1];
      i += 1;
    } else if (arg === "--repo-root" && argv[i + 1]) {
      opts.repoRoot = path.resolve(argv[i + 1]);
      i += 1;
    } else if (!arg.startsWith("-")) {
      opts.targets.push(arg);
    }
  }
  return opts;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const models =
    opts.targets.length > 0 ? opts.targets : discoverTearModels(opts.repoRoot);

  if (opts.list) {
    if (opts.json) {
      process.stdout.write(
        `${JSON.stringify({ count: models.length, models }, null, 2)}\n`,
      );
    } else {
      for (const model of models) {
        process.stdout.write(`${model}\n`);
      }
    }
    return;
  }

  if (models.length === 0) {
    process.stderr.write("No Tear models discovered.\n");
    process.exitCode = 1;
    return;
  }
  if (!Number.isInteger(opts.runs) || opts.runs < 1) {
    process.stderr.write("--runs must be a positive integer.\n");
    process.exitCode = 1;
    return;
  }

  const invocation = resolveTearInvocation(opts.repoRoot);
  const runArgs = [
    ...invocation.prefixArgs,
    "test",
    "--runs",
    String(opts.runs),
    "--json",
    ...models,
  ];
  const proc = spawnSync(invocation.command, runArgs, {
    cwd: opts.repoRoot,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
    shell: invocation.shell,
  });

  if (proc.error) {
    process.stderr.write(
      `Failed to invoke Tear runner: ${proc.error.message}\n`,
    );
    process.exitCode = 1;
    return;
  }

  let parsed;
  try {
    parsed = JSON.parse(proc.stdout);
  } catch (err) {
    process.stderr.write(
      `Failed to parse Tear JSON output: ${err.message}\n${proc.stderr || proc.stdout}\n`,
    );
    process.exitCode = proc.status || 1;
    return;
  }

  const summary = normalizeTearJsonToFormalSummary(parsed, models);
  const incompleteExecution =
    summary.executed_models < summary.discovered_models;
  const processFailed = proc.status !== 0 || Boolean(proc.signal);

  if (opts.formalOut) {
    const outPath = path.resolve(opts.formalOut);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, `${JSON.stringify(summary, null, 2)}\n`, "utf8");
  }

  if (opts.json) {
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  } else {
    process.stdout.write(
      `Tear suite: ${summary.passed_models}/${summary.executed_models} passed (${summary.discovered_models} discovered, ${opts.runs} runs/model, ${summary.tla_violations} violation(s), ${summary.masked_models} masked)\n`,
    );
    for (const item of summary.results) {
      if (!item.passed) {
        process.stdout.write(
          `  FAIL ${item.id} (${item.target}): ${item.failure_name ?? "unknown"} — ${item.failure_message ?? ""}\n`,
        );
      }
    }
  }

  if (incompleteExecution) {
    process.stderr.write(
      `Tear suite incomplete: executed ${summary.executed_models} of ${summary.discovered_models} discovered model(s).\n`,
    );
  }
  if (processFailed && summary.tla_violations === 0) {
    process.stderr.write(
      `Tear runner exited with status=${proc.status ?? "null"} signal=${proc.signal ?? "none"}.\n`,
    );
  }

  process.exitCode =
    summary.tla_violations === 0 && !incompleteExecution && !processFailed
      ? 0
      : 1;
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main();
}
