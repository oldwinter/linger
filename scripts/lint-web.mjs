#!/usr/bin/env node
// Runs ESLint for @linger/web across balanced, disjoint file shards so each
// child process resets TypeScript's TypeChecker cache instead of accumulating
// >6 GiB of V8 heap across thousands of TSX/TS files in a single process.
//
// Sharded mode activates ONLY when zero positional targets are passed and
// every CLI flag belongs to the small verified safe allowlist. Any other flag,
// value, or explicit target delegates directly to a single ESLint invocation
// after validating that no cache flag targets an existing file, symlink, or
// non-empty directory.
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
export const DEFAULT_KILL_GRACE_MS = 1_000;
export const SHARD_CACHE_MARKER = ".lint-web-shards.json";
export const SHARD_CACHE_SCHEMA = "linger-web-lint-shards-v1";
export const SHARD_CACHE_MANAGED_BY = "scripts/lint-web.mjs";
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

const LINTABLE_EXTENSION_LIST = [...LINTABLE_EXTENSIONS];

// Only directories ignored recursively across the repository (`**/dist/**` in
// eslint.config.mjs plus ESLint's built-in `**/node_modules/**`). Root-anchored
// ignores in eslint.config.mjs (`coverage/**`, `.git/`, etc.) must NOT skip
// nested subdirectories inside apps/web.
export const RECURSIVE_IGNORED_DIRS = new Set(["node_modules", "dist"]);

// Complete ESLint 10.5.0 option table (aligned with eslint/lib/options.js) so
// both single-process cache validation and positional-target detection match
// optionator's exact lexer rules (including `-`, `-.eslintcache`, short flag
// groups, `--flag=value`, negative numbers, and `--`).
const ESLINT_SHORT_ALIASES = {
  c: "config",
  o: "output-file",
  f: "format",
  h: "help",
  v: "version",
};

const ESLINT_VALUE_TAKING_OPTIONS = new Set([
  "config",
  "ext",
  "global",
  "parser",
  "parser-options",
  "plugin",
  "rule",
  "fix-type",
  "ignore-pattern",
  "ignore-path",
  "stdin-filename",
  "max-warnings",
  "output-file",
  "format",
  "report-unused-disable-directives-severity",
  "report-unused-inline-configs",
  "cache-file",
  "cache-location",
  "cache-strategy",
  "suppress-rule",
  "suppressions-location",
  "print-config",
  "flag",
  "concurrency",
  "env",
  "resolve-plugins-relative-to",
  "rulesdir",
]);

// Flags for which prepending default targets would alter or break ESLint CLI
// behavior even when no positional file targets are present.
const NO_DEFAULT_TARGETS_OPTIONS = new Set([
  "stdin",
  "print-config",
  "inspect-config",
  "init",
  "env-info",
  "mcp",
  "help",
  "version",
]);

// Matches optionator's exact flag and negative-number token patterns
// (optionator/lib/index.js lines 354 & 421). Notably `-`, `-.eslintcache`,
// `-_file`, and `---weird` do NOT match either regex and are therefore parsed
// as option values when a value-taking option is pending, or as positional
// targets otherwise.
const OPTIONATOR_FLAG_RE = /^(--?)([a-zA-Z][-a-zA-Z0-9]*)(=)?(.*)$/;
const OPTIONATOR_NEG_NUM_RE = /^-([0-9]+(?:\.[0-9]+)?)$/;

const SAFE_SHARD_BOOLEAN_FLAGS = new Set([
  "--quiet",
  "--fix",
  "--fix-dry-run",
  "--color",
  "--no-color",
]);

const SAFE_CACHE_STRATEGIES = new Set(["content", "metadata"]);

const SHARD_CACHE_FILE_PATTERN = /^shard-(\d{2,})\.eslintcache$/;

export class WebLintError extends Error {
  constructor(message, exitCode = 2) {
    super(message);
    this.name = "WebLintError";
    this.exitCode = exitCode;
  }
}

/**
 * Checks whether a file path ends with one of ESLint's lintable JS/TS
 * extensions. Uses `path.basename` suffix matching instead of `path.extname`
 * because `path.extname("src/.js")` returns `""`, whereas ESLint lints literal
 * dotfiles such as `src/.js` and `.ts`.
 */
export function isLintableFilePath(filePath) {
  const base = path.basename(filePath);
  return LINTABLE_EXTENSION_LIST.some((ext) => base.endsWith(ext));
}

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
 * Tokenizes ESLint CLI argv using optionator's exact lexical rules for ESLint
 * 10.5.0 so both cache-path validation and positional-target detection agree
 * 100% with ESLint's own parser on `-`, `-.eslintcache`, short flag groups,
 * `--flag=value`, negative numbers, and `--`.
 */
export function tokenizeEslintArgs(argv) {
  const positionalTargets = [];
  const cacheArgs = [];
  const activeNoTargetFlags = new Set();
  let restPositional = false;
  let pendingValueOption = null;

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (restPositional) {
      positionalTargets.push(token);
      continue;
    }
    if (token === "--") {
      pendingValueOption = null;
      restPositional = true;
      continue;
    }

    const flagMatch = OPTIONATOR_FLAG_RE.exec(token);
    if (flagMatch) {
      // Starting a new flag while an option awaits a value is a syntax error
      // in optionator (ESLint exits 2 before touching any files).
      pendingValueOption = null;

      const isShort = flagMatch[1].length === 1;
      const rawName = flagMatch[2];
      const hasAssign = flagMatch[3] !== undefined;
      const inlineValue = hasAssign ? flagMatch[4] : undefined;

      if (isShort) {
        for (let j = 0; j < rawName.length; j += 1) {
          const alias = rawName[j];
          const canonical = ESLINT_SHORT_ALIASES[alias];
          if (!canonical) break;
          const isLast = j === rawName.length - 1;
          if (NO_DEFAULT_TARGETS_OPTIONS.has(canonical)) {
            if (isLast && hasAssign && inlineValue === "false") {
              activeNoTargetFlags.delete(canonical);
            } else {
              activeNoTargetFlags.add(canonical);
            }
          }
          if (ESLINT_VALUE_TAKING_OPTIONS.has(canonical)) {
            if (!isLast) break;
            if (!hasAssign) {
              pendingValueOption = canonical;
            }
          }
        }
        continue;
      }

      if (rawName.startsWith("no-")) {
        const baseName = rawName.slice(3);
        if (
          NO_DEFAULT_TARGETS_OPTIONS.has(baseName) &&
          !ESLINT_VALUE_TAKING_OPTIONS.has(baseName)
        ) {
          if (hasAssign && inlineValue === "false") {
            activeNoTargetFlags.add(baseName);
          } else {
            activeNoTargetFlags.delete(baseName);
          }
        }
        continue;
      }

      if (NO_DEFAULT_TARGETS_OPTIONS.has(rawName)) {
        if (
          !ESLINT_VALUE_TAKING_OPTIONS.has(rawName) &&
          hasAssign &&
          inlineValue === "false"
        ) {
          activeNoTargetFlags.delete(rawName);
        } else {
          activeNoTargetFlags.add(rawName);
        }
      }

      if (ESLINT_VALUE_TAKING_OPTIONS.has(rawName)) {
        if (hasAssign) {
          if (rawName === "cache-location" || rawName === "cache-file") {
            cacheArgs.push({ flag: `--${rawName}`, value: inlineValue });
          }
        } else {
          pendingValueOption = rawName;
        }
      }
      continue;
    }

    if (OPTIONATOR_NEG_NUM_RE.test(token)) {
      // optionator rejects bare negative numbers (`No -NUM option defined.`).
      pendingValueOption = null;
      continue;
    }

    if (pendingValueOption !== null) {
      if (
        pendingValueOption === "cache-location" ||
        pendingValueOption === "cache-file"
      ) {
        cacheArgs.push({ flag: `--${pendingValueOption}`, value: token });
      }
      pendingValueOption = null;
      continue;
    }

    positionalTargets.push(token);
  }

  return {
    positionalTargets,
    cacheArgs,
    prependDefaultTargets:
      positionalTargets.length === 0 && activeNoTargetFlags.size === 0,
  };
}

/**
 * Parses ESLint CLI arguments with a strict allowlist for sharded mode.
 * Any positional target, `--` separator, non-zero `--max-warnings`, disabled
 * cache flag (`--no-cache`, `--cache=false`), `--cache-file`, `--cache-location`
 * without `--cache`, empty/whitespace or missing/`-`-prefixed flag value, or
 * any non-allowlisted flag forces single-process delegation.
 */
export function parseLintArgs(argv) {
  const directInfo = tokenizeEslintArgs(argv);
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
      } else if (i + 1 < argv.length && !argv[i + 1].startsWith("-")) {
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
      } else if (i + 1 < argv.length && !argv[i + 1].startsWith("-")) {
        rawLoc = argv[i + 1];
        i += 1;
      } else {
        allowlisted = false;
        break;
      }
      if (rawLoc.trim().length === 0 || rawLoc.startsWith("-")) {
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
      } else if (i + 1 < argv.length && !argv[i + 1].startsWith("-")) {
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
    prependDefaultTargets: delegateDirect && directInfo.prependDefaultTargets,
    positionalTargets: directInfo.positionalTargets,
    cacheArgs: directInfo.cacheArgs,
    forwardedFlags: delegateDirect ? [] : forwardedFlags,
    cacheEnabled: delegateDirect ? false : cacheEnabled,
    cacheLocation: delegateDirect ? undefined : cacheLocation,
  };
}

/**
 * Validates every explicit `--cache-location` / `--cache-file` argument
 * extracted by `tokenizeEslintArgs` (including dash-prefixed values such as
 * `-`, `-.eslintcache`, and inline `--cache-location=--no-cache`) before
 * single-process delegation so native ESLint can never overwrite or delete an
 * existing file, symlink, or non-empty directory, and empty/whitespace paths
 * fail closed with exit code 2 without creating directories.
 */
export function validateDirectCacheArgs(cwd, argv) {
  const { cacheArgs } = tokenizeEslintArgs(argv);

  for (const { flag, value } of cacheArgs) {
    if (value.trim().length === 0) {
      throw new WebLintError(
        `Invalid empty or whitespace-only ${flag} value.`,
        2,
      );
    }

    const resolved = path.resolve(cwd, value);
    let stat;
    try {
      stat = fs.lstatSync(resolved);
    } catch (error) {
      if (error && error.code === "ENOENT") continue;
      throw new WebLintError(
        `Cannot inspect ${flag} "${resolved}": ${error instanceof Error ? error.message : String(error)}`,
        2,
      );
    }

    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new WebLintError(
        `Refusing to pass existing non-directory path "${resolved}" via ${flag} to ESLint.`,
        2,
      );
    }

    const entries = fs.readdirSync(resolved);
    if (entries.length > 0) {
      throw new WebLintError(
        `Refusing to pass non-empty directory "${resolved}" via ${flag} to single-process ESLint; pass a new path or empty directory.`,
        2,
      );
    }
  }
}

function toPosixPath(filePath) {
  return filePath.replaceAll("\\", "/");
}

/**
 * Verifies every configured target exists on disk before sharding.
 * Fails closed with exitCode 2 instead of silently skipping missing targets.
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
    throw new WebLintError(
      `Missing default @linger/web lint target(s) in ${cwd}: ${missing.join(", ")}`,
      2,
    );
  }
}

/**
 * Counts lintable files inside a file or directory, excluding only
 * recursively ignored directories (`node_modules`, `dist`).
 */
export function countLintableFiles(absPath) {
  const stat = fs.statSync(absPath);
  if (stat.isFile()) {
    return isLintableFilePath(absPath) ? 1 : 0;
  }
  if (!stat.isDirectory()) return 0;

  let total = 0;
  for (const entry of fs.readdirSync(absPath, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (RECURSIVE_IGNORED_DIRS.has(entry.name)) continue;
      total += countLintableFiles(path.join(absPath, entry.name));
    } else if (entry.isFile() && isLintableFilePath(entry.name)) {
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
      if (isLintableFilePath(absPath)) {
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
    if (isLintableFilePath(absPath)) {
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
 * Fails closed with exitCode 2 if any default target is missing or contains
 * zero lintable files (matching native ESLint's unmatched-pattern exit code).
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
    throw new WebLintError(
      `Base ESLint command line (${baseCommandLineChars} chars) already exceeds maxCommandLineChars (${maxCommandLineChars}).`,
      2,
    );
  }

  const maxUnitFiles = Math.max(
    1,
    Math.min(300, Math.floor(maxShardFiles / 2) || 1),
  );
  const units = [];
  for (const target of targets) {
    const beforeCount = units.length;
    collectPathUnits(cwd, target, maxUnitFiles, units);
    if (units.length === beforeCount) {
      throw new WebLintError(
        `No lintable files matching target "${target}" were found.`,
        2,
      );
    }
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
      throw new WebLintError(
        `Single lint target "${unit.path}" (${unitArgChars} chars) exceeds remaining command-line budget (${maxPathChars} chars).`,
        2,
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
    throw new WebLintError(
      `Invalid WEB_LINT_CONCURRENCY value "${raw}": expected a positive integer.`,
      2,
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

function isCanonicalShardCacheFileName(name) {
  if (typeof name !== "string" || name.includes("/") || name.includes("\\")) {
    return false;
  }
  const match = SHARD_CACHE_FILE_PATTERN.exec(name);
  if (!match) return false;
  const index = Number.parseInt(match[1], 10);
  return name === shardCacheFileName(index);
}

export function resolveShardCacheDir(cwd, cacheLocation) {
  if (cacheLocation !== undefined && cacheLocation.trim().length === 0) {
    throw new WebLintError(
      "Invalid empty or whitespace-only --cache-location value.",
      2,
    );
  }
  return cacheLocation
    ? path.resolve(cwd, cacheLocation)
    : path.resolve(cwd, DEFAULT_SHARD_CACHE_DIR_NAME);
}

function readVerifiedShardMarker(resolvedDir) {
  const markerPath = path.join(resolvedDir, SHARD_CACHE_MARKER);
  let markerStat;
  try {
    markerStat = fs.lstatSync(markerPath);
  } catch (error) {
    if (error && error.code === "ENOENT") {
      throw new WebLintError(
        `Refusing to use non-empty unmanaged directory "${resolvedDir}" as sharded ESLint cache (missing ${SHARD_CACHE_MARKER}).`,
        2,
      );
    }
    throw error;
  }

  if (!markerStat.isFile() || markerStat.isSymbolicLink()) {
    throw new WebLintError(
      `Refusing to use directory "${resolvedDir}": ${SHARD_CACHE_MARKER} is not a regular file.`,
      2,
    );
  }

  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(markerPath, "utf8"));
  } catch {
    throw new WebLintError(
      `Refusing to use directory "${resolvedDir}": ${SHARD_CACHE_MARKER} is not valid JSON.`,
      2,
    );
  }

  if (
    !parsed ||
    typeof parsed !== "object" ||
    Array.isArray(parsed) ||
    parsed.schema !== SHARD_CACHE_SCHEMA ||
    parsed.managedBy !== SHARD_CACHE_MANAGED_BY ||
    !Array.isArray(parsed.shards)
  ) {
    throw new WebLintError(
      `Refusing to use directory "${resolvedDir}": ${SHARD_CACHE_MARKER} failed schema validation.`,
      2,
    );
  }

  const seen = new Set();
  for (const name of parsed.shards) {
    if (!isCanonicalShardCacheFileName(name) || seen.has(name)) {
      throw new WebLintError(
        `Refusing to use directory "${resolvedDir}": ${SHARD_CACHE_MARKER} contains invalid or duplicate shard entry.`,
        2,
      );
    }
    seen.add(name);
  }

  return parsed;
}

function writeShardMarker(resolvedDir, shardNames) {
  const markerPath = path.join(resolvedDir, SHARD_CACHE_MARKER);
  const payload = {
    schema: SHARD_CACHE_SCHEMA,
    managedBy: SHARD_CACHE_MANAGED_BY,
    shards: shardNames,
  };
  fs.writeFileSync(markerPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
}

/**
 * Ensures the shard cache location is an owned directory.
 * - Rejects empty or whitespace-only `--cache-location` values with exitCode 2.
 * - NEVER deletes or overwrites ANY existing regular file or symlink (fails
 *   closed immediately).
 * - Non-empty existing directories MUST carry a valid `.lint-web-shards.json`
 *   marker with unique canonical shard names AND contain ONLY
 *   `.lint-web-shards.json` plus regular files listed in `marker.shards`
 *   (fails closed if any unowned file/symlink/subdir exists).
 * - Only prunes stale filenames explicitly recorded in `prevMarker.shards`.
 */
export function prepareShardCacheDir(cwd, cacheLocation, shardCount) {
  const resolvedDir = resolveShardCacheDir(cwd, cacheLocation);
  const nextShards = Array.from({ length: shardCount }, (_, index) =>
    shardCacheFileName(index),
  );
  const nextShardSet = new Set(nextShards);

  let stat;
  try {
    stat = fs.lstatSync(resolvedDir);
  } catch (error) {
    if (error && error.code !== "ENOENT") {
      throw new WebLintError(
        `Cannot inspect --cache-location "${resolvedDir}": ${error.message}`,
        2,
      );
    }
  }

  if (!stat) {
    fs.mkdirSync(resolvedDir, { recursive: true });
    writeShardMarker(resolvedDir, nextShards);
    return resolvedDir;
  }

  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new WebLintError(
      `--cache-location "${resolvedDir}" must be a directory for sharded lint (refusing to overwrite existing non-directory path).`,
      2,
    );
  }

  const entries = fs.readdirSync(resolvedDir, { withFileTypes: true });
  if (entries.length === 0) {
    writeShardMarker(resolvedDir, nextShards);
    return resolvedDir;
  }

  const prevMarker = readVerifiedShardMarker(resolvedDir);
  const ownedShardSet = new Set(prevMarker.shards);

  for (const entry of entries) {
    const isOwnedMarker =
      entry.name === SHARD_CACHE_MARKER &&
      entry.isFile() &&
      !entry.isSymbolicLink();
    const isOwnedShard =
      ownedShardSet.has(entry.name) &&
      entry.isFile() &&
      !entry.isSymbolicLink();
    if (!isOwnedMarker && !isOwnedShard) {
      throw new WebLintError(
        `Refusing to use cache directory "${resolvedDir}": unexpected unowned entry "${entry.name}".`,
        2,
      );
    }
  }

  for (const prevName of ownedShardSet) {
    if (!nextShardSet.has(prevName)) {
      fs.rmSync(path.join(resolvedDir, prevName), { force: true });
    }
  }

  writeShardMarker(resolvedDir, nextShards);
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

function runDirectEslint({
  execPath,
  eslintBin,
  cwd,
  argv,
  env,
  spawnFn,
  killGraceMs = DEFAULT_KILL_GRACE_MS,
}) {
  return new Promise((resolve, reject) => {
    const child = spawnFn(execPath, [eslintBin, ...argv], {
      cwd,
      env,
      stdio: "inherit",
    });

    let terminationSignal;
    let killTimer;
    const forwardSignal = (signal) => {
      if (!terminationSignal) {
        terminationSignal = signal;
      }
      try {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill(signal);
        }
      } catch {
        // Child already exited.
      }
      if (!killTimer) {
        killTimer = setTimeout(() => {
          try {
            if (child.exitCode === null && child.signalCode === null) {
              child.kill("SIGKILL");
            }
          } catch {
            // Child already exited.
          }
        }, killGraceMs);
        killTimer.unref();
      }
    };
    process.on("SIGINT", forwardSignal);
    process.on("SIGTERM", forwardSignal);

    const cleanup = () => {
      clearTimeout(killTimer);
      process.off("SIGINT", forwardSignal);
      process.off("SIGTERM", forwardSignal);
    };

    child.on("error", (error) => {
      cleanup();
      reject(error);
    });
    child.on("close", (code, signal) => {
      cleanup();
      if (terminationSignal) {
        resolve(signalExitCode(terminationSignal));
        return;
      }
      if (signal) {
        resolve(signalExitCode(signal));
        return;
      }
      resolve(code ?? 1);
    });
  });
}

async function terminateAndAwaitChildren(
  activeChildren,
  signal = "SIGTERM",
  killGraceMs = DEFAULT_KILL_GRACE_MS,
) {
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
      killTimer = setTimeout(() => resolve(true), killGraceMs);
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
  isAborted,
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

    if (isAborted()) {
      try {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL");
        }
      } catch {
        // Child already exited.
      }
    }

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
  killGraceMs = DEFAULT_KILL_GRACE_MS,
  stdout = process.stdout,
  stderr = process.stderr,
  spawnFn = spawn,
} = {}) {
  const parsed = parseLintArgs(argv);
  if (parsed.delegateDirect) {
    try {
      validateDirectCacheArgs(cwd, argv);
    } catch (error) {
      if (error instanceof WebLintError) {
        stderr.write(`${error.message}\n`);
        return error.exitCode;
      }
      throw error;
    }

    // Prepend default targets BEFORE raw args (matching `eslint <targets> <userArgs>`)
    // so missing-value trailing flags like `--cache-location` or `--ignore-pattern`
    // never swallow `src` and match native ESLint exit code 2.
    const directArgs = parsed.prependDefaultTargets
      ? [...targets, ...argv]
      : argv;
    return runDirectEslint({
      execPath,
      eslintBin,
      cwd,
      argv: directArgs,
      env,
      spawnFn,
      killGraceMs,
    });
  }

  let shards;
  let concurrency;
  let cacheDir;
  try {
    const plannedCacheDir = parsed.cacheEnabled
      ? resolveShardCacheDir(cwd, parsed.cacheLocation)
      : undefined;
    const baseCommandLineChars = estimateBaseCommandLineChars({
      execPath,
      eslintBin,
      forwardedFlags: parsed.forwardedFlags,
      cacheDir: plannedCacheDir,
    });

    shards = planShards(cwd, {
      targets,
      maxShardFiles,
      maxCommandLineChars,
      baseCommandLineChars,
    });
    if (shards.length === 0) return 0;

    const requestedConcurrency = resolveConcurrency(env, totalMemBytes);
    concurrency = Math.min(requestedConcurrency, shards.length);
    cacheDir = parsed.cacheEnabled
      ? prepareShardCacheDir(cwd, parsed.cacheLocation, shards.length)
      : undefined;
  } catch (error) {
    if (error instanceof WebLintError) {
      stderr.write(`${error.message}\n`);
      return error.exitCode;
    }
    throw error;
  }

  const activeChildren = new Map();
  let interruptedSignal;
  let fatalError;
  let terminationPromise;

  const triggerTermination = (signal) => {
    if (!terminationPromise) {
      terminationPromise = terminateAndAwaitChildren(
        activeChildren,
        signal,
        killGraceMs,
      );
    }
    return terminationPromise;
  };

  // Start SIGTERM + bounded SIGKILL escalation IMMEDIATELY upon external signal
  // so signal-ignoring children are killed promptly rather than blocking exit.
  const handleSignal = (signal) => {
    interruptedSignal = signal;
    void triggerTermination(signal);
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
          isAborted: () => Boolean(interruptedSignal || fatalError),
        });
      } catch (error) {
        if (!fatalError) fatalError = error;
        await triggerTermination("SIGTERM");
        return;
      }
    }
  }

  try {
    await Promise.all(Array.from({ length: concurrency }, () => worker()));
  } finally {
    process.off("SIGINT", handleSignal);
    process.off("SIGTERM", handleSignal);
    if (terminationPromise) {
      await terminationPromise;
    } else if (fatalError || interruptedSignal) {
      await triggerTermination(interruptedSignal ?? "SIGTERM");
    }
    // Flush diagnostics from any completed shards in deterministic shard order
    // even if a later shard failed to spawn (e.g. ENOENT).
    if (!inheritStdio) {
      for (const result of results) {
        if (!result) continue;
        if (result.stdout.length > 0) stdout.write(result.stdout);
        if (result.stderr.length > 0) stderr.write(result.stderr);
      }
    }
  }

  if (fatalError) {
    throw fatalError;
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
      process.exitCode =
        error && typeof error.exitCode === "number" ? error.exitCode : 1;
    });
}
