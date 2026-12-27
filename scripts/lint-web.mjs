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
import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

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

// Matches optionator's exact flag and negative-number token patterns
// (optionator/lib/index.js lines 354 & 421) for raw `--cache-location` /
// `--cache-file` fallback scanning before `--`.
const OPTIONATOR_FLAG_RE = /^(--?)([a-zA-Z][-a-zA-Z0-9]*)(=)?(.*)$/;
const OPTIONATOR_NEG_NUM_RE = /^-([0-9]+(?:\.[0-9]+)?)$/;

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_PACKAGE_JSON = path.resolve(SCRIPT_DIR, "../apps/web/package.json");
const eslintCliOptionsCache = new Map();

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
 * Resolves the installed `eslint` package directory, preferring `cwd`, then
 * `apps/web`, then the repository root containing `scripts/lint-web.mjs`.
 */
export function resolveEslintPackageDir(cwd) {
  const candidates = [];
  if (cwd) {
    candidates.push(path.join(path.resolve(cwd), "package.json"));
  }
  candidates.push(WEB_PACKAGE_JSON, import.meta.url);

  for (const anchor of candidates) {
    try {
      const req = createRequire(anchor);
      const pkgPath = req.resolve("eslint/package.json");
      return path.dirname(pkgPath);
    } catch {
      // Try next resolution anchor.
    }
  }

  throw new Error(
    "Could not locate eslint/package.json from cwd, apps/web, or scripts/lint-web.mjs",
  );
}

function loadEslintCliOptions(cwd) {
  const eslintDir = resolveEslintPackageDir(cwd);
  let cliOptions = eslintCliOptionsCache.get(eslintDir);
  if (!cliOptions) {
    const req = createRequire(path.join(eslintDir, "package.json"));
    const createCliOptions = req(path.join(eslintDir, "lib", "options.js"));
    cliOptions = createCliOptions();
    eslintCliOptionsCache.set(eslintDir, cliOptions);
  }
  return cliOptions;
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
 * Scans raw CLI argv before `--` for every `--cache-location` / `--cache-file`
 * occurrence (both inline `=` and separate values including `-` and
 * `-.eslintcache`) so even repeated flags or syntax-error invocations never
 * bypass cache-target protection.
 */
function scanRawCacheArgs(argv) {
  const rawCacheArgs = [];
  let hasExplicitCacheFile = false;

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--") break;

    if (token === "--cache-location" || token === "--cache-file") {
      if (token === "--cache-file") hasExplicitCacheFile = true;
      if (i + 1 < argv.length) {
        const next = argv[i + 1];
        if (
          next !== "--" &&
          !OPTIONATOR_FLAG_RE.test(next) &&
          !OPTIONATOR_NEG_NUM_RE.test(next)
        ) {
          rawCacheArgs.push({ flag: token, value: next });
          i += 1;
        }
      }
      continue;
    }

    if (token.startsWith("--cache-location=")) {
      rawCacheArgs.push({
        flag: "--cache-location",
        value: token.slice("--cache-location=".length),
      });
      continue;
    }

    if (token.startsWith("--cache-file=")) {
      hasExplicitCacheFile = true;
      rawCacheArgs.push({
        flag: "--cache-file",
        value: token.slice("--cache-file=".length),
      });
    }
  }

  return { rawCacheArgs, hasExplicitCacheFile };
}

/**
 * Inspects ESLint CLI arguments using the installed `eslint/lib/options.js`
 * (`optionator`) parser plus exact 1:1 `eslint/bin/eslint.js` pre-parse checks
 * (`--init`, `--mcp`, and literal `--stdin`) and raw cache-flag scanning.
 * Eliminates parser drift on double-dash short aliases (`--f`, `--o`, `--c`,
 * `--h`, `--v`), negated aliases (`--no-h`, `--no-v`), whitespace around
 * boolean values (`--help= false`), repeated `-- --`, and `--stdin=true`.
 */
export function inspectEslintArgs(argv, { cwd } = {}) {
  const { rawCacheArgs, hasExplicitCacheFile } = scanRawCacheArgs(argv);

  // Exact 1:1 match with eslint/bin/eslint.js lines 169, 181, and 193:
  // `--init` and `--mcp` spawn external CLIs before optionator runs, and ONLY
  // a literal `--stdin` token (NOT `--stdin=true`) triggers readStdin().
  const hasBinShortCircuit =
    argv.includes("--init") ||
    argv.includes("--mcp") ||
    argv.includes("--stdin");

  const cacheArgs = [];
  const seenCacheKeys = new Set();
  const addCacheArg = (flag, value) => {
    const key = `${flag}\0${value}`;
    if (seenCacheKeys.has(key)) return;
    seenCacheKeys.add(key);
    cacheArgs.push({ flag, value });
  };

  for (const entry of rawCacheArgs) {
    addCacheArg(entry.flag, entry.value);
  }

  const cliOptions = loadEslintCliOptions(cwd);
  try {
    const parsed = cliOptions.parse(["node", "eslint", ...argv]);
    if (parsed.cacheLocation !== undefined) {
      addCacheArg("--cache-location", parsed.cacheLocation);
    }
    if (
      parsed.cacheFile !== undefined &&
      (hasExplicitCacheFile || parsed.cacheFile !== ".eslintcache")
    ) {
      addCacheArg("--cache-file", parsed.cacheFile);
    }

    const positionalTargets = Array.isArray(parsed._) ? parsed._ : [];
    const hasCliShortCircuit = Boolean(
      parsed.help ||
      parsed.version ||
      parsed.envInfo ||
      parsed.printConfig ||
      parsed.inspectConfig,
    );

    return {
      parseError: false,
      positionalTargets,
      cacheArgs,
      prependDefaultTargets:
        positionalTargets.length === 0 &&
        !hasBinShortCircuit &&
        !hasCliShortCircuit,
    };
  } catch {
    // Syntax / missing-value errors cause ESLint to exit 2 before linting.
    // Prepending default targets BEFORE raw args preserves trailing missing-value
    // flags (so `src` is never swallowed as a flag value).
    return {
      parseError: true,
      positionalTargets: [],
      cacheArgs,
      prependDefaultTargets: !hasBinShortCircuit,
    };
  }
}

/**
 * Parses ESLint CLI arguments with a strict allowlist for sharded mode.
 * Any positional target, `--` separator, non-zero `--max-warnings`, disabled
 * cache flag (`--no-cache`, `--cache=false`), `--cache-file`, `--cache-location`
 * or `--cache-strategy` without `--cache`, repeated `--cache-location`,
 * empty/whitespace or missing/`-`-prefixed flag value, conflicting
 * `--fix` + `--fix-dry-run`, or any non-allowlisted flag forces single-process
 * delegation guided by ESLint's own `lib/options.js` parser.
 */
export function parseLintArgs(argv, { cwd } = {}) {
  const forwardedFlags = [];
  let cacheEnabled = false;
  let cacheLocation;
  let hasCacheStrategy = false;
  let hasFix = false;
  let hasFixDryRun = false;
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
      if (name === "--fix") hasFix = true;
      if (name === "--fix-dry-run") hasFixDryRun = true;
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
      if (cacheLocation !== undefined) {
        allowlisted = false;
        break;
      }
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
      hasCacheStrategy = true;
      forwardedFlags.push("--cache-strategy", rawStrategy);
      continue;
    }

    // Any other flag (including --no-cache, --cache-file, --ext,
    // --ignore-pattern, --suppress-all, --format/-f/--f, --output-file/-o/--o,
    // --rule, --config/-c/--c, --stdin, --help, unknown flags, etc.) delegates
    // directly using ESLint's own optionator parser.
    allowlisted = false;
    break;
  }

  // Never allow --cache-location/--cache-strategy in sharded mode without
  // --cache, or mutually exclusive --fix + --fix-dry-run.
  if ((cacheLocation !== undefined || hasCacheStrategy) && !cacheEnabled) {
    allowlisted = false;
  }
  if (hasFix && hasFixDryRun) {
    allowlisted = false;
  }

  if (allowlisted) {
    return {
      delegateDirect: false,
      prependDefaultTargets: false,
      positionalTargets: [],
      cacheArgs: [],
      forwardedFlags,
      cacheEnabled,
      cacheLocation,
    };
  }

  const directInfo = inspectEslintArgs(argv, { cwd });

  return {
    delegateDirect: true,
    prependDefaultTargets: directInfo.prependDefaultTargets,
    positionalTargets: directInfo.positionalTargets,
    cacheArgs: directInfo.cacheArgs,
    forwardedFlags: [],
    cacheEnabled: false,
    cacheLocation: undefined,
  };
}

function isPathWithinPrefix(targetPath, prefix) {
  const rel = path.relative(prefix, targetPath);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function normalizeRealPathForCompare(p) {
  const normalized = path.resolve(p);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function collectTrustedCacheAnchors(resolvedTarget, cwd) {
  const rawCandidates = [
    path.parse(resolvedTarget).root,
    os.tmpdir(),
    cwd ? path.resolve(cwd) : undefined,
  ].filter(Boolean);

  // Allow macOS-style system root symlinks (`/var -> /private/var`,
  // `/tmp -> /private/tmp`, `/etc -> /private/etc`) without weakening
  // user-level symlink checks below those prefixes.
  if (path.parse(resolvedTarget).root === "/") {
    for (const sysPrefix of ["/var", "/tmp", "/etc"]) {
      try {
        const st = fs.lstatSync(sysPrefix);
        if (st.isSymbolicLink()) {
          const real = fs.realpathSync(sysPrefix);
          if (real === `/private${sysPrefix}`) {
            rawCandidates.push(sysPrefix, real);
          }
        }
      } catch {
        // Ignore missing system prefix.
      }
    }
  }

  const anchors = new Map();
  for (const candidate of rawCandidates) {
    const resolved = path.resolve(candidate);
    try {
      const real = fs.realpathSync(resolved);
      if (!anchors.has(resolved)) anchors.set(resolved, real);
      if (!anchors.has(real)) anchors.set(real, real);
    } catch {
      // Ignore non-existent anchor candidate.
    }
  }

  let bestAnchor = path.parse(resolvedTarget).root;
  let bestReal = bestAnchor;
  try {
    bestReal = fs.realpathSync(bestAnchor);
  } catch {
    // Fallback to raw root if realpath fails.
  }

  for (const [anchor, real] of anchors.entries()) {
    if (
      isPathWithinPrefix(resolvedTarget, anchor) &&
      anchor.length > bestAnchor.length
    ) {
      bestAnchor = anchor;
      bestReal = real;
    }
  }

  return { anchor: bestAnchor, anchorReal: bestReal };
}

/**
 * Verifies that `resolvedTarget` and every existing ancestor below its trusted
 * root anchor (`cwd`, `os.tmpdir()`, macOS `/var`/`/tmp`/`/etc`, or FS root)
 * contain zero symbolic links and zero non-directory ancestors, and confirms
 * the deepest existing ancestor's `realpathSync` matches the anchor-normalized
 * path. Returns the `fs.Stats` of `resolvedTarget` if it exists, or `null` if
 * `resolvedTarget` does not exist yet.
 */
export function inspectSafeCachePath(
  resolvedTarget,
  { cwd, flag = "--cache-location" } = {},
) {
  const { anchor, anchorReal } = collectTrustedCacheAnchors(
    resolvedTarget,
    cwd,
  );
  const relFromAnchor = path.relative(anchor, resolvedTarget);
  const segments =
    relFromAnchor === ""
      ? []
      : relFromAnchor.split(path.sep).filter((segment) => segment.length > 0);

  let current = anchor;
  let deepestExisting = anchor;
  let targetStat = null;

  if (segments.length === 0) {
    let stat;
    try {
      stat = fs.lstatSync(resolvedTarget);
    } catch (error) {
      if (error && error.code === "ENOENT") return null;
      throw new WebLintError(
        `Cannot inspect ${flag} "${resolvedTarget}": ${error instanceof Error ? error.message : String(error)}`,
        2,
      );
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new WebLintError(
        `Refusing to use existing non-directory path "${resolvedTarget}" via ${flag} (must be a directory).`,
        2,
      );
    }
    targetStat = stat;
  } else {
    for (let i = 0; i < segments.length; i += 1) {
      current = path.join(current, segments[i]);
      const isFinal = i === segments.length - 1;
      let stat;
      try {
        stat = fs.lstatSync(current);
      } catch (error) {
        if (error && error.code === "ENOENT") {
          break;
        }
        throw new WebLintError(
          `Cannot inspect ${flag} path segment "${current}": ${error instanceof Error ? error.message : String(error)}`,
          2,
        );
      }

      if (stat.isSymbolicLink()) {
        throw new WebLintError(
          isFinal
            ? `Refusing to use symbolic link "${current}" via ${flag} (must be a directory).`
            : `Refusing to traverse symbolic link ancestor "${current}" for ${flag} "${resolvedTarget}".`,
          2,
        );
      }

      if (!stat.isDirectory()) {
        throw new WebLintError(
          isFinal
            ? `Refusing to use existing non-directory path "${current}" via ${flag} (must be a directory).`
            : `Refusing to traverse non-directory ancestor "${current}" for ${flag} "${resolvedTarget}".`,
          2,
        );
      }

      deepestExisting = current;
      if (isFinal) {
        targetStat = stat;
      }
    }
  }

  // Defense-in-depth: confirm the deepest existing ancestor resolves cleanly
  // under the anchor's real path (catches directory junctions / symlink escapes).
  let actualReal;
  try {
    actualReal = fs.realpathSync(deepestExisting);
  } catch (error) {
    throw new WebLintError(
      `Cannot resolve real path for ${flag} ancestor "${deepestExisting}": ${error instanceof Error ? error.message : String(error)}`,
      2,
    );
  }
  const relDeepest = path.relative(anchor, deepestExisting);
  const expectedReal =
    relDeepest === "" ? anchorReal : path.join(anchorReal, relDeepest);
  if (
    normalizeRealPathForCompare(actualReal) !==
    normalizeRealPathForCompare(expectedReal)
  ) {
    throw new WebLintError(
      `Refusing to traverse redirected ancestor "${deepestExisting}" (resolves to "${actualReal}") for ${flag} "${resolvedTarget}".`,
      2,
    );
  }

  return targetStat;
}

/**
 * Validates every explicit `--cache-location` / `--cache-file` argument
 * discovered by `inspectEslintArgs` (both real `eslint/lib/options.js` parsing
 * and raw argv scanning, including dash-prefixed values such as `-`,
 * `-.eslintcache`, and inline `--cache-location=--no-cache`) before
 * single-process delegation so native ESLint can never overwrite or delete an
 * existing file, symlink, symlink ancestor, or non-empty directory, and
 * empty/whitespace paths fail closed with exit code 2 without creating
 * directories.
 */
export function validateDirectCacheArgs(cwd, argv, precomputedCacheArgs) {
  const cacheArgs =
    precomputedCacheArgs ?? inspectEslintArgs(argv, { cwd }).cacheArgs;

  for (const { flag, value } of cacheArgs) {
    if (value.trim().length === 0) {
      throw new WebLintError(
        `Invalid empty or whitespace-only ${flag} value.`,
        2,
      );
    }

    const resolved = path.resolve(cwd, value);
    const stat = inspectSafeCachePath(resolved, { cwd, flag });
    if (!stat) continue;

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

/**
 * Atomically writes `.lint-web-shards.json` via a same-directory unique temp
 * file + `renameSync` so a signal or crash mid-write never corrupts the marker,
 * and cleans up the temp file on any write/rename failure.
 */
export function writeShardMarker(
  resolvedDir,
  shardNames,
  {
    writeFileSync = fs.writeFileSync,
    renameSync = fs.renameSync,
    rmSync = fs.rmSync,
  } = {},
) {
  const markerPath = path.join(resolvedDir, SHARD_CACHE_MARKER);
  const tmpPath = path.join(
    resolvedDir,
    `${SHARD_CACHE_MARKER}.tmp.${process.pid}.${crypto.randomBytes(6).toString("hex")}`,
  );
  const payload = {
    schema: SHARD_CACHE_SCHEMA,
    managedBy: SHARD_CACHE_MANAGED_BY,
    shards: shardNames,
  };
  const serialized = `${JSON.stringify(payload, null, 2)}\n`;
  try {
    writeFileSync(tmpPath, serialized, { encoding: "utf8", flag: "wx" });
    renameSync(tmpPath, markerPath);
  } catch (error) {
    if (error?.code !== "EEXIST") {
      try {
        rmSync(tmpPath, { force: true });
      } catch {
        // Best-effort cleanup of temp marker on failure.
      }
    }
    throw error;
  }
}

/**
 * Ensures the shard cache location is an owned directory.
 * - Rejects empty or whitespace-only `--cache-location` values with exitCode 2.
 * - Rejects ANY symbolic link or non-directory at the target OR any existing
 *   ancestor segment (fails closed immediately with zero writes/mkdirs).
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

  const stat = inspectSafeCachePath(resolvedDir, {
    cwd,
    flag: "--cache-location",
  });

  if (!stat) {
    fs.mkdirSync(resolvedDir, { recursive: true });
    writeShardMarker(resolvedDir, nextShards);
    return resolvedDir;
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

export function resolveEslintBin(cwd) {
  const eslintDir = resolveEslintPackageDir(cwd);
  const pkgPath = path.join(eslintDir, "package.json");
  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  const binRel = typeof pkg.bin === "string" ? pkg.bin : pkg.bin?.eslint;
  if (!binRel) {
    throw new Error(`Could not locate eslint CLI entry in ${pkgPath}`);
  }
  return path.resolve(eslintDir, binRel);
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
  eslintBin = resolveEslintBin(cwd),
  targets = DEFAULT_TARGETS,
  maxShardFiles = DEFAULT_MAX_SHARD_FILES,
  maxCommandLineChars = DEFAULT_MAX_COMMAND_LINE_CHARS,
  killGraceMs = DEFAULT_KILL_GRACE_MS,
  stdout = process.stdout,
  stderr = process.stderr,
  spawnFn = spawn,
} = {}) {
  const parsed = parseLintArgs(argv, { cwd });
  if (parsed.delegateDirect) {
    try {
      validateDirectCacheArgs(cwd, argv, parsed.cacheArgs);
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
