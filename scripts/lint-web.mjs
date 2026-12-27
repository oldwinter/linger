#!/usr/bin/env node
// Runs ESLint for @linger/web across balanced, disjoint file shards so each
// child process resets TypeScript's TypeChecker cache instead of accumulating
// >6 GiB of V8 heap across thousands of TSX/TS files in a single process.
// Explicit file/directory targets and single-invocation ESLint flags delegate
// directly to a single ESLint invocation with verbatim arguments.
import { spawn } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const DEFAULT_TARGETS = [
  "src",
  "e2e",
  "scripts",
  "build-assets.mjs",
  "panel-url-preview.mjs",
  "postcss.config.mjs",
  "static-host.mjs",
  "vite.config.ts",
  "vite.infographic-preview.config.ts",
  "vite.mermaid-preview.config.ts",
  "vitest.config.ts",
];

export const DEFAULT_MAX_SHARD_FILES = 900;
export const DEFAULT_MAX_ARGV_CHARS = 20_000;
export const MIN_PARALLEL_RAM_BYTES = 12 * 1024 ** 3;

export const LINTABLE_EXTENSIONS = new Set([
  ".js",
  ".cjs",
  ".mjs",
  ".jsx",
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
]);

export const IGNORED_DIRS = new Set([
  "node_modules",
  "coverage",
  "dist",
  ".worktrees",
  ".linger-runtime",
  "playwright-report",
  "test-results",
  ".claude",
  ".cache",
]);

const VALUE_TAKING_FLAGS = new Set([
  "-c",
  "--config",
  "--ext",
  "--global",
  "--parser",
  "--parser-options",
  "--plugin",
  "--rule",
  "--fix-type",
  "--ignore-pattern",
  "--stdin-filename",
  "--max-warnings",
  "-o",
  "--output-file",
  "-f",
  "--format",
  "--report-unused-disable-directives-severity",
  "--report-unused-inline-configs",
  "--cache-file",
  "--cache-location",
  "--cache-strategy",
  "--suppress-rule",
  "--suppressions-location",
  "--print-config",
  "--flag",
  "--concurrency",
  "--env",
  "--resolve-plugins-relative-to",
  "--rulesdir",
]);

const VERBATIM_DELEGATION_FLAGS = new Set([
  "--stdin",
  "--print-config",
  "--inspect-config",
  "--init",
  "--env-info",
  "--mcp",
  "-h",
  "--help",
  "-v",
  "--version",
]);

const SINGLE_PROCESS_OUTPUT_FLAGS = new Set(["-o", "--output-file"]);

const SHARD_CACHE_FILE_PATTERN = /^shard-\d+\.eslintcache$/;

function splitFlagToken(token) {
  const equalsIndex = token.indexOf("=");
  if (equalsIndex === -1) {
    return { name: token, inlineValue: undefined };
  }
  return {
    name: token.slice(0, equalsIndex),
    inlineValue: token.slice(equalsIndex + 1),
  };
}

/**
 * Parses ESLint CLI arguments without mistaking flag values for positional
 * targets. Preserves forwarded flags (minus cache location flags, which are
 * assigned per shard) and determines whether sharding applies.
 */
export function parseLintArgs(argv) {
  const forwardedFlags = [];
  const positionalTargets = [];
  let cacheEnabled = false;
  let cacheLocation;
  let verbatimDelegation = false;
  let singleProcessWithDefaults = false;
  let afterDoubleDash = false;

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (afterDoubleDash) {
      positionalTargets.push(token);
      continue;
    }
    if (token === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (!token.startsWith("-") || token === "-") {
      positionalTargets.push(token);
      continue;
    }

    const { name, inlineValue } = splitFlagToken(token);
    if (VERBATIM_DELEGATION_FLAGS.has(name)) {
      verbatimDelegation = true;
    }
    if (SINGLE_PROCESS_OUTPUT_FLAGS.has(name)) {
      singleProcessWithDefaults = true;
    }

    if (name === "--cache") {
      cacheEnabled = true;
      forwardedFlags.push(token);
      continue;
    }
    if (name === "--no-cache") {
      cacheEnabled = false;
      forwardedFlags.push(token);
      continue;
    }

    if (name === "--cache-location" || name === "--cache-file") {
      if (inlineValue !== undefined) {
        cacheLocation = inlineValue;
      } else if (i + 1 < argv.length) {
        cacheLocation = argv[i + 1];
        i += 1;
      }
      continue;
    }

    if (VALUE_TAKING_FLAGS.has(name)) {
      forwardedFlags.push(token);
      if (inlineValue === undefined && i + 1 < argv.length) {
        forwardedFlags.push(argv[i + 1]);
        i += 1;
      }
      continue;
    }

    forwardedFlags.push(token);
  }

  const delegateDirect =
    verbatimDelegation ||
    singleProcessWithDefaults ||
    positionalTargets.length > 0;
  const appendDefaultTargets =
    singleProcessWithDefaults &&
    !verbatimDelegation &&
    positionalTargets.length === 0;

  return {
    delegateDirect,
    appendDefaultTargets,
    positionalTargets,
    forwardedFlags,
    cacheEnabled,
    cacheLocation,
  };
}

function toPosixPath(filePath) {
  return filePath.replaceAll("\\", "/");
}

/**
 * Counts lintable files inside a file or directory, excluding ignored dirs.
 */
export function countLintableFiles(absPath) {
  const stat = fs.statSync(absPath);
  if (stat.isFile()) {
    return LINTABLE_EXTENSIONS.has(path.extname(absPath)) ? 1 : 0;
  }
  if (!stat.isDirectory()) return 0;

  let total = 0;
  for (const entry of fs.readdirSync(absPath, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      total += countLintableFiles(path.join(absPath, entry.name));
    } else if (
      entry.isFile() &&
      LINTABLE_EXTENSIONS.has(path.extname(entry.name))
    ) {
      total += 1;
    }
  }
  return total;
}

/**
 * Enumerates every lintable relative POSIX path covered by `targets` in `cwd`.
 */
export function collectLintableFiles(cwd, targets = DEFAULT_TARGETS) {
  const files = [];

  function walk(relPath) {
    const absPath = path.join(cwd, relPath);
    if (!fs.existsSync(absPath)) return;
    const stat = fs.statSync(absPath);
    if (stat.isFile()) {
      if (LINTABLE_EXTENSIONS.has(path.extname(absPath))) {
        files.push(toPosixPath(relPath));
      }
      return;
    }
    if (!stat.isDirectory()) return;

    const entries = fs
      .readdirSync(absPath, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.isDirectory() && IGNORED_DIRS.has(entry.name)) continue;
      walk(path.posix.join(toPosixPath(relPath), entry.name));
    }
  }

  for (const target of targets) {
    walk(target);
  }
  return files;
}

function collectPathUnits(cwd, relPath, maxUnitFiles, out) {
  const absPath = path.join(cwd, relPath);
  if (!fs.existsSync(absPath)) return;
  const stat = fs.statSync(absPath);
  if (stat.isFile()) {
    if (LINTABLE_EXTENSIONS.has(path.extname(absPath))) {
      out.push({ path: toPosixPath(relPath), fileCount: 1 });
    }
    return;
  }
  if (!stat.isDirectory()) return;

  const total = countLintableFiles(absPath);
  if (total === 0) return;
  if (total <= maxUnitFiles) {
    out.push({ path: toPosixPath(relPath), fileCount: total });
    return;
  }

  const entries = fs
    .readdirSync(absPath, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.isDirectory() && IGNORED_DIRS.has(entry.name)) continue;
    collectPathUnits(
      cwd,
      path.posix.join(toPosixPath(relPath), entry.name),
      maxUnitFiles,
      out,
    );
  }
}

/**
 * Partitions `targets` into deterministic, pairwise-disjoint, directory-packed
 * shards bounded by both `maxShardFiles` and `maxArgvChars` (Windows-safe).
 */
export function planShards(
  cwd,
  {
    targets = DEFAULT_TARGETS,
    maxShardFiles = DEFAULT_MAX_SHARD_FILES,
    maxArgvChars = DEFAULT_MAX_ARGV_CHARS,
  } = {},
) {
  const maxUnitFiles = Math.max(
    1,
    Math.min(300, Math.floor(maxShardFiles / 2) || 1),
  );
  const units = [];
  for (const target of targets) {
    collectPathUnits(cwd, target, maxUnitFiles, units);
  }

  const totalFiles = units.reduce((sum, unit) => sum + unit.fileCount, 0);
  if (totalFiles === 0) return [];

  const targetShardCount = Math.max(1, Math.ceil(totalFiles / maxShardFiles));
  const shards = [];
  let remainingFiles = totalFiles;
  let remainingShards = targetShardCount;
  let current = { paths: [], fileCount: 0, argvChars: 0 };

  for (const unit of units) {
    const unitArgChars = unit.path.length + 1;
    const wouldExceedFiles = current.fileCount + unit.fileCount > maxShardFiles;
    const wouldExceedArgv = current.argvChars + unitArgChars > maxArgvChars;

    let shouldBalanceFlush = false;
    if (current.fileCount > 0 && remainingShards > 1) {
      const targetForCurrent = Math.ceil(remainingFiles / remainingShards);
      const afterFlushRemaining = remainingFiles - current.fileCount;
      const fitsRemainingShards =
        afterFlushRemaining <= (remainingShards - 1) * maxShardFiles;
      if (
        fitsRemainingShards &&
        current.fileCount >= targetForCurrent * 0.85 &&
        Math.abs(current.fileCount + unit.fileCount - targetForCurrent) >
          Math.abs(current.fileCount - targetForCurrent)
      ) {
        shouldBalanceFlush = true;
      }
    }

    if (
      current.fileCount > 0 &&
      (wouldExceedFiles || wouldExceedArgv || shouldBalanceFlush)
    ) {
      shards.push(current);
      remainingFiles -= current.fileCount;
      remainingShards = Math.max(1, remainingShards - 1);
      current = { paths: [], fileCount: 0, argvChars: 0 };
    }

    current.paths.push(unit.path);
    current.fileCount += unit.fileCount;
    current.argvChars += unitArgChars;
  }

  if (current.fileCount > 0) {
    shards.push(current);
  }

  return shards;
}

/**
 * Resolves shard concurrency from `WEB_LINT_CONCURRENCY`, defaulting to 1 and
 * clamping values > 1 down to 1 on hosts with less than 12 GiB total RAM.
 */
export function resolveConcurrency(
  env = process.env,
  totalMemBytes = os.totalmem(),
) {
  const raw = env.WEB_LINT_CONCURRENCY?.trim();
  if (!raw) return 1;
  if (!/^[1-9]\d*$/.test(raw)) {
    throw new Error(
      `Invalid WEB_LINT_CONCURRENCY value "${raw}": expected a positive integer.`,
    );
  }
  const requested = Number.parseInt(raw, 10);
  if (requested > 1 && totalMemBytes < MIN_PARALLEL_RAM_BYTES) {
    return 1;
  }
  return requested;
}

export function shardCacheFileName(shardIndex) {
  return `shard-${String(shardIndex).padStart(2, "0")}.eslintcache`;
}

/**
 * Ensures the shard cache location exists as a directory (migrating any legacy
 * single-file ESLint cache cleanly) and prunes stale shard cache files beyond
 * the current shard count.
 */
export function prepareShardCacheDir(cwd, cacheLocation, shardCount) {
  const resolvedDir = cacheLocation
    ? path.resolve(cwd, cacheLocation)
    : path.resolve(cwd, ".eslintcache-shards");

  let stat;
  try {
    stat = fs.lstatSync(resolvedDir);
  } catch (error) {
    if (error && error.code !== "ENOENT") throw error;
  }

  if (stat && !stat.isDirectory()) {
    fs.rmSync(resolvedDir, { force: true });
  }
  fs.mkdirSync(resolvedDir, { recursive: true });

  const expected = new Set();
  for (let i = 0; i < shardCount; i += 1) {
    expected.add(shardCacheFileName(i));
  }
  for (const entry of fs.readdirSync(resolvedDir, { withFileTypes: true })) {
    if (
      entry.isFile() &&
      SHARD_CACHE_FILE_PATTERN.test(entry.name) &&
      !expected.has(entry.name)
    ) {
      fs.rmSync(path.join(resolvedDir, entry.name), { force: true });
    }
  }

  return resolvedDir;
}

export function resolveEslintBin() {
  const require = createRequire(import.meta.url);
  const pkgPath = require.resolve("eslint/package.json");
  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  const binRel = typeof pkg.bin === "string" ? pkg.bin : pkg.bin?.eslint;
  if (!binRel) {
    throw new Error(`Could not locate eslint CLI entry in ${pkgPath}`);
  }
  return path.resolve(path.dirname(pkgPath), binRel);
}

function signalExitCode(signal) {
  const num = os.constants.signals[signal];
  return typeof num === "number" ? 128 + num : 1;
}

function runDirectEslint(eslintBin, cwd, argv, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [eslintBin, ...argv], {
      cwd,
      env,
      stdio: "inherit",
    });

    const forwardSignal = (signal) => {
      if (!child.killed) child.kill(signal);
    };
    process.on("SIGINT", forwardSignal);
    process.on("SIGTERM", forwardSignal);

    child.on("error", (error) => {
      process.off("SIGINT", forwardSignal);
      process.off("SIGTERM", forwardSignal);
      reject(error);
    });
    child.on("close", (code, signal) => {
      process.off("SIGINT", forwardSignal);
      process.off("SIGTERM", forwardSignal);
      if (signal) {
        resolve(signalExitCode(signal));
        return;
      }
      resolve(code ?? 1);
    });
  });
}

function runShardProcess({
  eslintBin,
  cwd,
  args,
  env,
  inheritStdio,
  activeChildren,
}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [eslintBin, ...args], {
      cwd,
      env,
      stdio: inheritStdio ? "inherit" : ["ignore", "pipe", "pipe"],
    });
    activeChildren.add(child);

    let stdout = "";
    let stderr = "";
    if (!inheritStdio) {
      child.stdout.on("data", (chunk) => {
        stdout += chunk;
      });
      child.stderr.on("data", (chunk) => {
        stderr += chunk;
      });
    }

    child.on("error", (error) => {
      activeChildren.delete(child);
      reject(error);
    });
    child.on("close", (code, signal) => {
      activeChildren.delete(child);
      resolve({
        code: signal ? signalExitCode(signal) : (code ?? 1),
        signal,
        stdout,
        stderr,
      });
    });
  });
}

export async function runWebLint({
  argv = process.argv.slice(2),
  cwd = process.cwd(),
  env = process.env,
  totalMemBytes = os.totalmem(),
  eslintBin = resolveEslintBin(),
  targets = DEFAULT_TARGETS,
  maxShardFiles = DEFAULT_MAX_SHARD_FILES,
  maxArgvChars = DEFAULT_MAX_ARGV_CHARS,
  stdout = process.stdout,
  stderr = process.stderr,
} = {}) {
  const parsed = parseLintArgs(argv);
  if (parsed.delegateDirect) {
    const directArgs = parsed.appendDefaultTargets
      ? [...argv, ...targets]
      : argv;
    return runDirectEslint(eslintBin, cwd, directArgs, env);
  }

  const shards = planShards(cwd, { targets, maxShardFiles, maxArgvChars });
  if (shards.length === 0) return 0;

  const requestedConcurrency = resolveConcurrency(env, totalMemBytes);
  const concurrency = Math.min(requestedConcurrency, shards.length);
  const cacheDir = parsed.cacheEnabled
    ? prepareShardCacheDir(cwd, parsed.cacheLocation, shards.length)
    : undefined;

  const activeChildren = new Set();
  let interruptedSignal;
  const handleSignal = (signal) => {
    interruptedSignal = signal;
    for (const child of activeChildren) {
      if (!child.killed) child.kill(signal);
    }
  };
  process.on("SIGINT", handleSignal);
  process.on("SIGTERM", handleSignal);

  const results = new Array(shards.length);
  const inheritStdio =
    concurrency === 1 && stdout === process.stdout && stderr === process.stderr;
  let nextIndex = 0;

  async function worker() {
    while (!interruptedSignal) {
      const shardIndex = nextIndex;
      nextIndex += 1;
      if (shardIndex >= shards.length) break;

      const shardArgs = [...parsed.forwardedFlags];
      if (cacheDir) {
        shardArgs.push(
          "--cache-location",
          path.join(cacheDir, shardCacheFileName(shardIndex)),
        );
      }
      shardArgs.push(...shards[shardIndex].paths);

      results[shardIndex] = await runShardProcess({
        eslintBin,
        cwd,
        args: shardArgs,
        env,
        inheritStdio,
        activeChildren,
      });
    }
  }

  try {
    await Promise.all(Array.from({ length: concurrency }, () => worker()));
  } finally {
    process.off("SIGINT", handleSignal);
    process.off("SIGTERM", handleSignal);
  }

  if (!inheritStdio) {
    for (const result of results) {
      if (!result) continue;
      if (result.stdout) stdout.write(result.stdout);
      if (result.stderr) stderr.write(result.stderr);
    }
  }

  if (interruptedSignal) {
    return signalExitCode(interruptedSignal);
  }

  for (const result of results) {
    if (result && result.code !== 0) {
      return result.code;
    }
  }
  return 0;
}

const isMain =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMain) {
  runWebLint()
    .then((exitCode) => {
      process.exit(exitCode);
    })
    .catch((error) => {
      process.stderr.write(
        `${error instanceof Error ? error.message : String(error)}\n`,
      );
      process.exit(1);
    });
}
