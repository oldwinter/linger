#!/usr/bin/env node
// Runs ESLint for @linger/web across balanced, disjoint file shards so each
// child process resets TypeScript's TypeChecker cache instead of accumulating
// >6 GiB of V8 heap across thousands of TSX/TS files in a single process.
//
// Sharded mode activates ONLY when zero positional targets are passed and
// every CLI flag belongs to the small verified safe allowlist. Any other flag,
// value, or explicit target delegates directly to a single ESLint invocation
// without modifying any cache files or directories.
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
export const DEFAULT_MAX_COMMAND_LINE_CHARS = 24_000;
export const MIN_PARALLEL_RAM_BYTES = 12 * 1024 ** 3;
export const SHARD_CACHE_MARKER = ".lint-web-shards.json";
export const DEFAULT_SHARD_CACHE_DIR_NAME = ".eslintcache-web-shards";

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

// Only directories ignored recursively across the repository (`**/dist/**` in
// eslint.config.mjs plus ESLint's built-in `**/node_modules/**` and
// `**/.git/**`). Root-anchored ignores in eslint.config.mjs (such as
// `coverage/**`) must NOT skip nested subdirectories inside apps/web.
export const RECURSIVE_IGNORED_DIRS = new Set(["node_modules", "dist", ".git"]);

// Used solely to distinguish flag values from positional file targets when
// delegating directly to single-process ESLint.
const ESLINT_VALUE_TAKING_FLAGS = new Set([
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

// Flags for which appending default targets would alter or break ESLint CLI
// behavior even when no positional file targets are present.
const NO_DEFAULT_TARGETS_FLAGS = new Set([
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

const SAFE_SHARD_BOOLEAN_FLAGS = new Set([
  "--quiet",
  "--fix",
  "--fix-dry-run",
  "--color",
  "--no-color",
]);

const SAFE_CACHE_STRATEGIES = new Set(["content", "metadata"]);

const SHARD_CACHE_FILE_PATTERN = /^shard-\d+\.eslintcache$/;
const CHILD_KILL_GRACE_MS = 2_000;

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

function scanForDirectDelegation(argv) {
  const positionalTargets = [];
  let hasNoTargetsMetaFlag = false;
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
    if (NO_DEFAULT_TARGETS_FLAGS.has(name)) {
      hasNoTargetsMetaFlag = true;
    }
    if (
      ESLINT_VALUE_TAKING_FLAGS.has(name) &&
      inlineValue === undefined &&
      i + 1 < argv.length
    ) {
      i += 1;
    }
  }

  return {
    positionalTargets,
    appendDefaultTargets:
      positionalTargets.length === 0 && !hasNoTargetsMetaFlag,
  };
}

/**
 * Parses ESLint CLI arguments with a strict allowlist for sharded mode.
 * Any positional target, `--` separator, non-zero `--max-warnings`, disabled
 * cache flag (`--no-cache`, `--cache=false`), `--cache-file`, `--cache-location`
 * without `--cache`, or any non-allowlisted flag forces verbatim single-process
 * delegation without touching any cache paths.
 */
export function parseLintArgs(argv) {
  const directInfo = scanForDirectDelegation(argv);
  const forwardedFlags = [];
  let cacheEnabled = false;
  let cacheLocation;
  let allowlisted = true;

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--" || !token.startsWith("-") || token === "-") {
      allowlisted = false;
      break;
    }

    const { name, inlineValue } = splitFlagToken(token);

    if (SAFE_SHARD_BOOLEAN_FLAGS.has(name)) {
      if (inlineValue !== undefined) {
        allowlisted = false;
        break;
      }
      forwardedFlags.push(token);
      continue;
    }

    if (name === "--max-warnings") {
      let rawValue;
      if (inlineValue !== undefined) {
        rawValue = inlineValue;
      } else if (i + 1 < argv.length) {
        rawValue = argv[i + 1];
        i += 1;
      } else {
        allowlisted = false;
        break;
      }
      if (rawValue !== "0") {
        allowlisted = false;
        break;
      }
      forwardedFlags.push("--max-warnings=0");
      continue;
    }

    if (name === "--cache") {
      if (inlineValue !== undefined) {
        allowlisted = false;
        break;
      }
      cacheEnabled = true;
      forwardedFlags.push("--cache");
      continue;
    }

    if (name === "--cache-location") {
      let rawLoc;
      if (inlineValue !== undefined) {
        rawLoc = inlineValue;
      } else if (i + 1 < argv.length) {
        rawLoc = argv[i + 1];
        i += 1;
      } else {
        allowlisted = false;
        break;
      }
      if (rawLoc.length === 0) {
        allowlisted = false;
        break;
      }
      cacheLocation = rawLoc;
      continue;
    }

    if (name === "--cache-strategy") {
      let rawStrategy;
      if (inlineValue !== undefined) {
        rawStrategy = inlineValue;
      } else if (i + 1 < argv.length) {
        rawStrategy = argv[i + 1];
        i += 1;
      } else {
        allowlisted = false;
        break;
      }
      if (!SAFE_CACHE_STRATEGIES.has(rawStrategy)) {
        allowlisted = false;
        break;
      }
      forwardedFlags.push("--cache-strategy", rawStrategy);
      continue;
    }

    // Any other flag (including --no-cache, --cache-file, --ext,
    // --ignore-pattern, --suppress-all, --format/-f, --output-file/-o, --rule,
    // --config/-c, --stdin, --help, unknown flags, etc.) delegates directly.
    allowlisted = false;
    break;
  }

  // Never allow --cache-location in sharded mode unless --cache is also set.
  if (cacheLocation !== undefined && !cacheEnabled) {
    allowlisted = false;
  }

  const delegateDirect =
    !allowlisted || directInfo.positionalTargets.length > 0;

  return {
    delegateDirect,
    appendDefaultTargets: delegateDirect && directInfo.appendDefaultTargets,
    positionalTargets: directInfo.positionalTargets,
    forwardedFlags: delegateDirect ? [] : forwardedFlags,
    cacheEnabled: delegateDirect ? false : cacheEnabled,
    cacheLocation: delegateDirect ? undefined : cacheLocation,
  };
}

function toPosixPath(filePath) {
  return filePath.replaceAll("\\", "/");
}

/**
 * Verifies every configured target exists on disk before sharding.
 * Fails closed instead of silently skipping missing default targets.
 */
export function assertTargetsExist(cwd, targets = DEFAULT_TARGETS) {
  const missing = [];
  for (const target of targets) {
    const absPath = path.join(cwd, target);
    if (!fs.existsSync(absPath)) {
      missing.push(target);
    }
  }
  if (missing.length > 0) {
    throw new Error(
      `Missing default @linger/web lint target(s) in ${cwd}: ${missing.join(", ")}`,
    );
  }
}

/**
 * Counts lintable files inside a file or directory, excluding only
 * recursively ignored directories (`node_modules`, `dist`, `.git`).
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
      if (RECURSIVE_IGNORED_DIRS.has(entry.name)) continue;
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
      if (entry.isDirectory() && RECURSIVE_IGNORED_DIRS.has(entry.name)) {
        continue;
      }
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
    if (entry.isDirectory() && RECURSIVE_IGNORED_DIRS.has(entry.name)) {
      continue;
    }
    collectPathUnits(
      cwd,
      path.posix.join(toPosixPath(relPath), entry.name),
      maxUnitFiles,
      out,
    );
  }
}

/**
 * Conservative per-argument character cost under Windows CreateProcess quoting
 * (quotes + separator + escaping slack).
 */
export function estimateArgChars(arg) {
  return arg.length + 3;
}

/**
 * Conservative full child command-line length estimate across executable path
 * and every argv token (used to stay safely under Windows's 32,767-char limit).
 */
export function estimateCommandLineChars(execPath, args) {
  let total = estimateArgChars(execPath);
  for (const arg of args) {
    total += estimateArgChars(arg);
  }
  return total;
}

/**
 * Computes fixed per-shard command-line overhead before path arguments are
 * appended (`execPath`, `eslintBin`, forwarded flags, and worst-case
 * `--cache-location` path).
 */
export function estimateBaseCommandLineChars({
  execPath = process.execPath,
  eslintBin = "",
  forwardedFlags = [],
  cacheDir,
} = {}) {
  const baseArgs = [eslintBin, ...forwardedFlags];
  if (cacheDir) {
    baseArgs.push(
      "--cache-location",
      path.join(cacheDir, shardCacheFileName(999)),
    );
  }
  return estimateCommandLineChars(execPath, baseArgs);
}

/**
 * Partitions `targets` into deterministic, pairwise-disjoint, directory-packed
 * shards bounded by both `maxShardFiles` and full child command-line budget
 * `maxCommandLineChars` (safely below Windows's 32,767-char CreateProcess cap).
 */
export function planShards(
  cwd,
  {
    targets = DEFAULT_TARGETS,
    maxShardFiles = DEFAULT_MAX_SHARD_FILES,
    maxCommandLineChars = DEFAULT_MAX_COMMAND_LINE_CHARS,
    baseCommandLineChars = 0,
  } = {},
) {
  assertTargetsExist(cwd, targets);

  const maxPathChars = maxCommandLineChars - baseCommandLineChars;
  if (maxPathChars <= 0) {
    throw new Error(
      `Base ESLint command line (${baseCommandLineChars} chars) already exceeds maxCommandLineChars (${maxCommandLineChars}).`,
    );
  }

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
  let current = {
    paths: [],
    fileCount: 0,
    pathChars: 0,
    estimatedCommandLineChars: baseCommandLineChars,
  };

  for (const unit of units) {
    const unitArgChars = estimateArgChars(unit.path);
    if (unitArgChars > maxPathChars) {
      throw new Error(
        `Single lint target "${unit.path}" (${unitArgChars} chars) exceeds remaining command-line budget (${maxPathChars} chars).`,
      );
    }

    const wouldExceedFiles = current.fileCount + unit.fileCount > maxShardFiles;
    const wouldExceedCmdLine =
      baseCommandLineChars + current.pathChars + unitArgChars >
      maxCommandLineChars;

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
      (wouldExceedFiles || wouldExceedCmdLine || shouldBalanceFlush)
    ) {
      shards.push(current);
      remainingFiles -= current.fileCount;
      remainingShards = Math.max(1, remainingShards - 1);
      current = {
        paths: [],
        fileCount: 0,
        pathChars: 0,
        estimatedCommandLineChars: baseCommandLineChars,
      };
    }

    current.paths.push(unit.path);
    current.fileCount += unit.fileCount;
    current.pathChars += unitArgChars;
    current.estimatedCommandLineChars =
      baseCommandLineChars + current.pathChars;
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

export function resolveShardCacheDir(cwd, cacheLocation) {
  return cacheLocation
    ? path.resolve(cwd, cacheLocation)
    : path.resolve(cwd, DEFAULT_SHARD_CACHE_DIR_NAME);
}

/**
 * Checks whether an existing file is a valid legacy ESLint / file-entry-cache
 * file (or empty file) before migrating it to a shard cache directory.
 * Refuses arbitrary unrelated files to fail closed against data loss.
 */
export function isLegacyEslintCacheFile(filePath) {
  const content = fs.readFileSync(filePath, "utf8").trim();
  if (content.length === 0) return true;

  let parsed;
  try {
    parsed = JSON.parse(content);
  } catch {
    return false;
  }

  // ESLint flat-cache/flatted JSON array: [{ "<path>": "<index>", ... }, ...]
  if (Array.isArray(parsed) && parsed.length >= 1) {
    const root = parsed[0];
    if (!root || typeof root !== "object" || Array.isArray(root)) {
      return false;
    }
    const entries = Object.entries(root);
    return entries.every(
      ([key, value]) => typeof key === "string" && typeof value === "string",
    );
  }

  // Older plain-object file-entry-cache format
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    const entries = Object.entries(parsed);
    return (
      entries.length > 0 &&
      entries.every(
        ([key, value]) =>
          typeof key === "string" &&
          value !== null &&
          typeof value === "object" &&
          !Array.isArray(value) &&
          ("hash" in value || "mtime" in value || "meta" in value),
      )
    );
  }

  return false;
}

/**
 * Ensures the shard cache location exists as a directory (safely migrating
 * only verified legacy ESLint cache files) and prunes stale `shard-*.eslintcache`
 * files ONLY when the directory carries our ownership marker file.
 */
export function prepareShardCacheDir(cwd, cacheLocation, shardCount) {
  const resolvedDir = resolveShardCacheDir(cwd, cacheLocation);

  let stat;
  try {
    stat = fs.lstatSync(resolvedDir);
  } catch (error) {
    if (error && error.code !== "ENOENT") throw error;
  }

  let createdOrMigrated = false;
  if (stat) {
    if (stat.isSymbolicLink() || (!stat.isFile() && !stat.isDirectory())) {
      throw new Error(
        `Refusing to use non-directory cache path "${resolvedDir}" as a shard cache directory.`,
      );
    }
    if (stat.isFile()) {
      if (!isLegacyEslintCacheFile(resolvedDir)) {
        throw new Error(
          `Refusing to replace non-ESLint file "${resolvedDir}" with a shard cache directory.`,
        );
      }
      fs.rmSync(resolvedDir, { force: true });
      fs.mkdirSync(resolvedDir, { recursive: true });
      createdOrMigrated = true;
    }
  } else {
    fs.mkdirSync(resolvedDir, { recursive: true });
    createdOrMigrated = true;
  }

  const markerPath = path.join(resolvedDir, SHARD_CACHE_MARKER);
  let hasMarker = fs.existsSync(markerPath);

  if (
    !hasMarker &&
    (createdOrMigrated || fs.readdirSync(resolvedDir).length === 0)
  ) {
    fs.writeFileSync(
      markerPath,
      `${JSON.stringify({ version: 1, managedBy: "scripts/lint-web.mjs" })}\n`,
      "utf8",
    );
    hasMarker = true;
  }

  if (hasMarker) {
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

function runDirectEslint({ execPath, eslintBin, cwd, argv, env, spawnFn }) {
  return new Promise((resolve, reject) => {
    const child = spawnFn(execPath, [eslintBin, ...argv], {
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

async function terminateAndAwaitChildren(activeChildren, signal = "SIGTERM") {
  const entries = [...activeChildren.entries()];
  if (entries.length === 0) return;

  for (const [child] of entries) {
    try {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill(signal);
      }
    } catch {
      // Child already exited.
    }
  }

  const allSettled = Promise.allSettled(entries.map(([, settled]) => settled));
  let killTimer;
  const timedOut = await Promise.race([
    allSettled.then(() => false),
    new Promise((resolve) => {
      killTimer = setTimeout(() => resolve(true), CHILD_KILL_GRACE_MS);
      killTimer.unref();
    }),
  ]);
  clearTimeout(killTimer);

  if (timedOut) {
    for (const [child] of entries) {
      try {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL");
        }
      } catch {
        // Child already exited.
      }
    }
    await allSettled;
  }
}

function runShardProcess({
  execPath,
  eslintBin,
  cwd,
  args,
  env,
  inheritStdio,
  activeChildren,
  spawnFn,
}) {
  return new Promise((resolve, reject) => {
    const child = spawnFn(execPath, [eslintBin, ...args], {
      cwd,
      env,
      stdio: inheritStdio ? "inherit" : ["ignore", "pipe", "pipe"],
    });

    let resolveSettled;
    const settled = new Promise((res) => {
      resolveSettled = res;
    });
    activeChildren.set(child, settled);

    const stdoutChunks = [];
    const stderrChunks = [];
    if (!inheritStdio) {
      child.stdout.on("data", (chunk) => {
        stdoutChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      });
      child.stderr.on("data", (chunk) => {
        stderrChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      });
    }

    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      activeChildren.delete(child);
      resolveSettled();
    };

    child.on("error", (error) => {
      finish();
      reject(error);
    });
    child.on("close", (code, signal) => {
      finish();
      resolve({
        code: signal ? signalExitCode(signal) : (code ?? 1),
        signal,
        stdout: Buffer.concat(stdoutChunks),
        stderr: Buffer.concat(stderrChunks),
      });
    });
  });
}

export async function runWebLint({
  argv = process.argv.slice(2),
  cwd = process.cwd(),
  env = process.env,
  totalMemBytes = os.totalmem(),
  execPath = process.execPath,
  eslintBin = resolveEslintBin(),
  targets = DEFAULT_TARGETS,
  maxShardFiles = DEFAULT_MAX_SHARD_FILES,
  maxCommandLineChars = DEFAULT_MAX_COMMAND_LINE_CHARS,
  stdout = process.stdout,
  stderr = process.stderr,
  spawnFn = spawn,
} = {}) {
  const parsed = parseLintArgs(argv);
  if (parsed.delegateDirect) {
    const directArgs = parsed.appendDefaultTargets
      ? [...argv, ...targets]
      : argv;
    return runDirectEslint({
      execPath,
      eslintBin,
      cwd,
      argv: directArgs,
      env,
      spawnFn,
    });
  }

  const plannedCacheDir = parsed.cacheEnabled
    ? resolveShardCacheDir(cwd, parsed.cacheLocation)
    : undefined;
  const baseCommandLineChars = estimateBaseCommandLineChars({
    execPath,
    eslintBin,
    forwardedFlags: parsed.forwardedFlags,
    cacheDir: plannedCacheDir,
  });

  const shards = planShards(cwd, {
    targets,
    maxShardFiles,
    maxCommandLineChars,
    baseCommandLineChars,
  });
  if (shards.length === 0) return 0;

  const requestedConcurrency = resolveConcurrency(env, totalMemBytes);
  const concurrency = Math.min(requestedConcurrency, shards.length);
  const cacheDir = parsed.cacheEnabled
    ? prepareShardCacheDir(cwd, parsed.cacheLocation, shards.length)
    : undefined;

  const activeChildren = new Map();
  let interruptedSignal;
  let fatalError;
  const handleSignal = (signal) => {
    interruptedSignal = signal;
    for (const [child] of activeChildren) {
      try {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill(signal);
        }
      } catch {
        // Child already exited.
      }
    }
  };
  process.on("SIGINT", handleSignal);
  process.on("SIGTERM", handleSignal);

  const results = new Array(shards.length);
  const inheritStdio =
    concurrency === 1 && stdout === process.stdout && stderr === process.stderr;
  let nextIndex = 0;

  async function worker() {
    while (!interruptedSignal && !fatalError) {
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

      try {
        results[shardIndex] = await runShardProcess({
          execPath,
          eslintBin,
          cwd,
          args: shardArgs,
          env,
          inheritStdio,
          activeChildren,
          spawnFn,
        });
      } catch (error) {
        if (!fatalError) fatalError = error;
        await terminateAndAwaitChildren(activeChildren, "SIGTERM");
        return;
      }
    }
  }

  try {
    await Promise.all(Array.from({ length: concurrency }, () => worker()));
    if (fatalError) {
      await terminateAndAwaitChildren(activeChildren, "SIGTERM");
      throw fatalError;
    }
    if (interruptedSignal) {
      await terminateAndAwaitChildren(activeChildren, interruptedSignal);
    }
  } finally {
    process.off("SIGINT", handleSignal);
    process.off("SIGTERM", handleSignal);
  }

  if (!inheritStdio) {
    for (const result of results) {
      if (!result) continue;
      if (result.stdout.length > 0) stdout.write(result.stdout);
      if (result.stderr.length > 0) stderr.write(result.stderr);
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
      process.exitCode = exitCode;
    })
    .catch((error) => {
      process.stderr.write(
        `${error instanceof Error ? error.message : String(error)}\n`,
      );
      process.exitCode = 1;
    });
}
