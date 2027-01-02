#!/usr/bin/env node
// Diff-scoped local preflight runner, fast target preview (`--targets`), and
// cross-worktree local queue lock with multi-agent worker caps.
// Uses only Node.js built-ins + scripts/check-plan.mjs for sub-second startup.

import { execFileSync, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";

import { formatPlan, planChecks, readWorkspace } from "./check-plan.mjs";
import {
  DEFAULT_LOCAL_MAX_WORKERS,
  isCiEnvironment,
  resolveLocalMaxWorkers,
} from "./vitest-max-workers.mjs";

export { DEFAULT_LOCAL_MAX_WORKERS, isCiEnvironment, resolveLocalMaxWorkers };

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const SCRIPT_DIR = path.dirname(SCRIPT_PATH);
export const DEFAULT_REPO_ROOT = path.resolve(SCRIPT_DIR, "..");

export const DEFAULT_BASE_CANDIDATES = Object.freeze([
  "oldwinter/main",
  "origin/main",
  "main",
]);
export const DEFAULT_MAX_CLI_CHARS_WIN32 = 6_000;
export const DEFAULT_MAX_CLI_CHARS_POSIX = 24_000;
export const DEFAULT_MAX_CHUNK_ITEMS = 64;
export const DEFAULT_LOCK_STALE_MS = 15 * 60 * 1000;
export const DEFAULT_LOCK_TIMEOUT_MS = 10 * 60 * 1000;
export const DEFAULT_LOCK_POLL_MS = 250;
export const DEFAULT_MISSING_OWNER_GRACE_MS = 5_000;
export const DEFAULT_RECLAIM_LOCK_STALE_MS = 10_000;
export const WEB_ESLINT_MAX_OLD_SPACE_SIZE_MB = 6144;
export const LOCK_DIR_NAME = "linger-preflight.lock";
export const LOCK_OWNER_FILE = "owner.json";

const GIT_MAX_BUFFER = 64 * 1024 * 1024;
const LINTABLE_EXTENSIONS = new Set([
  ".js",
  ".cjs",
  ".mjs",
  ".jsx",
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
]);
const TYPECHECK_TRIGGER_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts"]);
const TEST_FILE_PATTERN = /\.(?:test|spec)\.[cm]?[jt]sx?$/i;
const DOC_LINK_TRIGGER_PATTERN =
  /(?:\.md$|^AGENTS\.md$|^CLAUDE\.md$|^\.claude\/rules\/|^docs\/|^\.agents\/skills\/|^scripts\/check-doc-links\.mjs$)/;
const CONTEXT_BUDGET_TRIGGER_PATTERN =
  /(?:^AGENTS\.md$|\/AGENTS\.md$|^CLAUDE\.md$|^\.agents\/skills\/[^/]+\/SKILL\.md$|^\.claude\/rules\/[^/]+\.md$|^scripts\/ci\/check-agent-context-budget\.mjs$)/;
const ROOT_CLEANLINESS_TRIGGER_PATTERN =
  /(?:^[^/]+$|^docs\/(?:evidence|pr-assets)\/|^scripts\/ci\/check-root-cleanliness\.mjs$)/;
const ENV_INVENTORY_TRIGGER_PATTERN =
  /(?:^\.env\.example$|^scripts\/env-inventory\.json$|^scripts\/check-env-inventory\.ts$|^apps\/[^/]+\/src\/|^packages\/[^/]+\/src\/|^apps\/web\/(?:vite\.config\.ts|static-host\.mjs)$|^apps\/(?:teamhub|computer\/local-daemon|relay)\/.*\.go$)/;
const RATCHET_FALLBACK_TRIGGER_PATTERN =
  /(?:^(?:apps|packages)\/.*\.(?:go|ts|tsx)$|^scripts\/file-size-ratchet(?:\.mjs|-baseline\.json)$)/;

const compareCodepoint = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

export function normalizeRepoPath(filePath) {
  return String(filePath ?? "")
    .trim()
    .replaceAll("\\", "/")
    .replace(/^\.\//, "")
    .replace(/^\/+/, "");
}

/**
 * Splits CLI argument arrays into bounded chunks to avoid Windows command-line
 * length limits (`CreateProcessW` 32 KiB / `cmd.exe` 8 KiB) and POSIX ARG_MAX.
 */
export function chunkArgsByLength(
  items,
  {
    maxChars = undefined,
    maxItems = DEFAULT_MAX_CHUNK_ITEMS,
    baseLength = 0,
    platform = process.platform,
  } = {},
) {
  if (!Array.isArray(items) || items.length === 0) return [];
  const charBudget =
    maxChars ??
    (platform === "win32"
      ? DEFAULT_MAX_CLI_CHARS_WIN32
      : DEFAULT_MAX_CLI_CHARS_POSIX);
  const itemBudget =
    Number.isSafeInteger(maxItems) && maxItems > 0
      ? maxItems
      : DEFAULT_MAX_CHUNK_ITEMS;
  const chunks = [];
  let current = [];
  let currentLength = Math.max(0, baseLength);

  for (const rawItem of items) {
    const item = String(rawItem);
    // Reserve space for shell quotes and separator.
    const argCost = item.length + 3;
    const wouldExceedChars =
      current.length > 0 && currentLength + argCost > charBudget;
    const wouldExceedItems = current.length >= itemBudget;

    if (wouldExceedChars || wouldExceedItems) {
      chunks.push(current);
      current = [];
      currentLength = Math.max(0, baseLength);
    }

    current.push(item);
    currentLength += argCost;
  }

  if (current.length > 0) chunks.push(current);
  return chunks;
}

export function createGitRunner(rootDir) {
  return (args) =>
    execFileSync("git", ["-c", "core.quotePath=false", ...args], {
      cwd: rootDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: GIT_MAX_BUFFER,
      windowsHide: true,
    });
}

function tryGit(git, args) {
  try {
    return git(args).trim();
  } catch {
    return null;
  }
}

export function resolveBaseRef(
  rootDir,
  {
    base = undefined,
    candidates = DEFAULT_BASE_CANDIDATES,
    git = createGitRunner(rootDir),
  } = {},
) {
  if (base) {
    const verified = tryGit(git, ["rev-parse", "--verify", `${base}^{commit}`]);
    if (!verified) {
      throw new Error(`Could not resolve base ref "${base}" as a git commit`);
    }
    const mergeBase = tryGit(git, ["merge-base", verified, "HEAD"]) ?? verified;
    return { baseRef: base, mergeBase, autoDetected: false };
  }

  for (const candidate of candidates) {
    const verified = tryGit(git, [
      "rev-parse",
      "--verify",
      "--quiet",
      `${candidate}^{commit}`,
    ]);
    if (verified) {
      const mergeBase =
        tryGit(git, ["merge-base", verified, "HEAD"]) ?? verified;
      return { baseRef: candidate, mergeBase, autoDetected: true };
    }
  }

  const head = tryGit(git, [
    "rev-parse",
    "--verify",
    "--quiet",
    "HEAD^{commit}",
  ]);
  if (head) {
    return { baseRef: "HEAD", mergeBase: head, autoDetected: true };
  }

  throw new Error(
    `Could not resolve any base ref (tried ${candidates.join(", ")}, HEAD)`,
  );
}

export function collectChangedFiles(
  rootDir,
  {
    base = undefined,
    candidates = DEFAULT_BASE_CANDIDATES,
    git = createGitRunner(rootDir),
    exists = fs.existsSync,
  } = {},
) {
  const { baseRef, mergeBase, autoDetected } = resolveBaseRef(rootDir, {
    base,
    candidates,
    git,
  });

  const diffRaw = git(["diff", "-z", "--name-only", "--no-renames", mergeBase]);
  const untrackedRaw = git([
    "ls-files",
    "-z",
    "--others",
    "--exclude-standard",
  ]);

  const unique = new Set();
  for (const record of [...diffRaw.split("\0"), ...untrackedRaw.split("\0")]) {
    const rel = normalizeRepoPath(record);
    if (rel) unique.add(rel);
  }

  const files = [...unique].sort(compareCodepoint);
  const existingFiles = [];
  const deletedFiles = [];
  for (const rel of files) {
    if (exists(path.join(rootDir, rel))) existingFiles.push(rel);
    else deletedFiles.push(rel);
  }

  return {
    baseRef,
    mergeBase,
    autoDetected,
    files,
    existingFiles,
    deletedFiles,
  };
}

function readPackageManifestSafe(
  rootDir,
  directory,
  readFile = fs.readFileSync,
) {
  const manifestPath =
    directory === "."
      ? path.join(rootDir, "package.json")
      : path.join(rootDir, directory, "package.json");
  try {
    return JSON.parse(readFile(manifestPath, "utf8"));
  } catch {
    return null;
  }
}

export function findColocatedTests(
  changedFiles,
  { rootDir, exists = fs.existsSync },
) {
  const tests = new Set();
  for (const rawFile of changedFiles) {
    const rel = normalizeRepoPath(rawFile);
    if (!rel) continue;
    const abs = path.join(rootDir, rel);
    if (TEST_FILE_PATTERN.test(rel)) {
      if (exists(abs)) tests.add(rel);
      continue;
    }

    const ext = path.posix.extname(rel).toLowerCase();
    if (!LINTABLE_EXTENSIONS.has(ext)) continue;

    const dir = path.posix.dirname(rel);
    const base = path.posix.basename(rel, ext);
    const prefix = dir === "." ? "" : `${dir}/`;
    const candidates = [
      `${prefix}${base}.test.ts`,
      `${prefix}${base}.test.tsx`,
      `${prefix}${base}.test.mjs`,
      `${prefix}${base}.spec.ts`,
      `${prefix}${base}.spec.tsx`,
      `${prefix}__tests__/${base}.test.ts`,
      `${prefix}__tests__/${base}.test.tsx`,
    ];

    if (rel.startsWith("apps/node-services/src/")) {
      const mirrored = rel
        .slice("apps/node-services/src/".length)
        .replace(/\.[^.]+$/, "");
      candidates.push(`apps/node-services/tests/${mirrored}.test.ts`);
    } else if (rel.startsWith("apps/chrome-extension/src/")) {
      const mirrored = rel
        .slice("apps/chrome-extension/src/".length)
        .replace(/\.[^.]+$/, "");
      candidates.push(`apps/chrome-extension/tests/${mirrored}.test.ts`);
    } else if (rel.startsWith("apps/computer/tools/")) {
      const mirrored = rel
        .slice("apps/computer/tools/".length)
        .replace(/\.[^.]+$/, "");
      candidates.push(`apps/computer/tests/${mirrored}.test.ts`);
    }

    for (const candidate of candidates) {
      if (exists(path.join(rootDir, candidate))) {
        tests.add(normalizeRepoPath(candidate));
      }
    }
  }
  return [...tests].sort(compareCodepoint);
}

function findOwningWorkspace(filePath, workspaceEntries) {
  for (const entry of workspaceEntries) {
    if (filePath.startsWith(`${entry.directory}/`)) {
      return entry;
    }
  }
  return null;
}

function hasGoSourceFiles(dirAbs, readdir = fs.readdirSync) {
  try {
    return readdir(dirAbs, { withFileTypes: true }).some(
      (entry) => entry.isFile() && entry.name.endsWith(".go"),
    );
  } catch {
    return false;
  }
}

export function computeGoTargets(
  changedFiles,
  {
    rootDir,
    exists = fs.existsSync,
    readdir = fs.readdirSync,
    platform = process.platform,
    maxChars = undefined,
  },
) {
  const modules = new Map();

  const findGoModuleDir = (relFile) => {
    let dir = path.posix.dirname(relFile);
    for (let depth = 0; depth < 24; depth += 1) {
      const candidate =
        dir === "."
          ? path.join(rootDir, "go.mod")
          : path.join(rootDir, dir, "go.mod");
      if (exists(candidate)) return dir;
      if (dir === "." || dir === "" || dir === "/") break;
      const parent = path.posix.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    return null;
  };

  for (const rawFile of changedFiles) {
    const rel = normalizeRepoPath(rawFile);
    if (!rel) continue;
    const base = path.posix.basename(rel);
    const isGoFile = rel.endsWith(".go");
    const isGoManifest = base === "go.mod" || base === "go.sum";
    if (!isGoFile && !isGoManifest) continue;

    const moduleDir = findGoModuleDir(rel);
    if (!moduleDir) continue;

    let entry = modules.get(moduleDir);
    if (!entry) {
      entry = {
        moduleDir,
        packages: new Set(),
        changedFiles: [],
        moduleManifestChanged: false,
      };
      modules.set(moduleDir, entry);
    }
    entry.changedFiles.push(rel);

    if (isGoManifest) {
      entry.moduleManifestChanged = true;
      entry.packages.add("./...");
      continue;
    }

    const fileDir = path.posix.dirname(rel);
    const absDir = path.join(rootDir, fileDir);
    if (!exists(absDir) || !hasGoSourceFiles(absDir, readdir)) continue;

    const relPkg = path.posix.relative(moduleDir, fileDir);
    entry.packages.add(relPkg === "" ? "./" : `./${relPkg}`);
  }

  const results = [];
  for (const moduleDir of [...modules.keys()].sort(compareCodepoint)) {
    const entry = modules.get(moduleDir);
    const packages = entry.packages.has("./...")
      ? ["./..."]
      : [...entry.packages].sort(compareCodepoint);
    if (packages.length === 0) continue;
    const changedSorted = [...new Set(entry.changedFiles)].sort(
      compareCodepoint,
    );
    results.push({
      moduleDir,
      packages,
      packageChunks: chunkArgsByLength(packages, {
        platform,
        maxChars,
        baseLength: 64,
      }),
      changedFiles: changedSorted,
      moduleManifestChanged: entry.moduleManifestChanged,
    });
  }
  return results;
}

function resolveVitestScopeForBucket(bucketDir, files, rootDir, exists) {
  if (bucketDir === "contracts") {
    const contractsCfg = "contracts/vitest.config.ts";
    if (exists(path.join(rootDir, contractsCfg))) {
      // contracts/vitest.config.ts declares root-relative include globs
      // (`contracts/tests/**/*.contract.test.ts`), so vitestCwd stays ".".
      return {
        vitestConfig: contractsCfg,
        vitestCwd: ".",
        vitestDir: null,
      };
    }
    return { vitestConfig: null, vitestCwd: ".", vitestDir: null };
  }

  if (bucketDir === ".") {
    const rootCfg = "vitest.config.ts";
    if (!exists(path.join(rootDir, rootCfg))) {
      return { vitestConfig: null, vitestCwd: ".", vitestDir: null };
    }
    const inScripts = files.some((f) => f.startsWith("scripts/"));
    const inE2e = files.some((f) => f.startsWith("e2e/"));
    // Scoping root vitest related to --dir scripts (or --dir e2e) prevents
    // scanning all 2,700+ app/package tests when only root scripts changed.
    const vitestDir =
      inScripts && !inE2e ? "scripts" : inE2e && !inScripts ? "e2e" : null;
    return { vitestConfig: rootCfg, vitestCwd: ".", vitestDir };
  }

  const cfgRel = `${bucketDir}/vitest.config.ts`;
  if (exists(path.join(rootDir, cfgRel))) {
    return {
      vitestConfig: cfgRel,
      vitestCwd: bucketDir,
      vitestDir: null,
    };
  }
  return { vitestConfig: null, vitestCwd: bucketDir, vitestDir: null };
}

function computeHygieneGates({ changedFiles, baseRef, rootDir, exists }) {
  const docMatch = changedFiles.find((f) => DOC_LINK_TRIGGER_PATTERN.test(f));
  const budgetMatch = changedFiles.find((f) =>
    CONTEXT_BUDGET_TRIGGER_PATTERN.test(f),
  );
  const rootMatch = changedFiles.find((f) =>
    ROOT_CLEANLINESS_TRIGGER_PATTERN.test(f),
  );
  const envMatch = changedFiles.find((f) =>
    ENV_INVENTORY_TRIGGER_PATTERN.test(f),
  );
  const ratchetFallbackMatch = changedFiles.find((f) =>
    RATCHET_FALLBACK_TRIGGER_PATTERN.test(f),
  );

  const unifiedRatchetPath = "scripts/ratchets/run-ratchets.mjs";
  const unifiedAvailable = exists(path.join(rootDir, unifiedRatchetPath));
  const fallbackRatchetPath = "scripts/file-size-ratchet.mjs";
  const fallbackAvailable = exists(path.join(rootDir, fallbackRatchetPath));

  let ratchets;
  if (unifiedAvailable && changedFiles.length > 0) {
    ratchets = {
      run: true,
      mode: "unified",
      unifiedAvailable: true,
      reason: "scripts/ratchets/run-ratchets.mjs present",
      command: ["node", unifiedRatchetPath, "--check", "--base", baseRef],
    };
  } else if (unifiedAvailable && changedFiles.length === 0) {
    ratchets = {
      run: false,
      mode: "skipped",
      unifiedAvailable: true,
      reason: "no changed files",
      command: null,
    };
  } else if (fallbackAvailable && ratchetFallbackMatch) {
    ratchets = {
      run: true,
      mode: "file-size-fallback",
      unifiedAvailable: false,
      reason: `PR-4 run-ratchets.mjs not present; fallback triggered by ${ratchetFallbackMatch}`,
      command: ["node", fallbackRatchetPath, "--check"],
    };
  } else {
    ratchets = {
      run: false,
      mode: "skipped",
      unifiedAvailable: false,
      reason:
        "PR-4 run-ratchets.mjs not present and no apps/packages source changed",
      command: null,
    };
  }

  return {
    docLinks: {
      run: Boolean(docMatch),
      reason: docMatch
        ? `triggered by ${docMatch}`
        : "no doc/skill files changed",
      command: docMatch ? ["node", "scripts/check-doc-links.mjs"] : null,
    },
    agentContextBudget: {
      run: Boolean(budgetMatch),
      reason: budgetMatch
        ? `triggered by ${budgetMatch}`
        : "no AGENTS.md, CLAUDE.md, skill, or rule files changed",
      command: budgetMatch
        ? ["node", "scripts/ci/check-agent-context-budget.mjs"]
        : null,
    },
    rootCleanliness: {
      run: Boolean(rootMatch),
      reason: rootMatch
        ? `triggered by ${rootMatch}`
        : "no root-level entries or PR media paths changed",
      command: rootMatch
        ? ["node", "scripts/ci/check-root-cleanliness.mjs", "--base", baseRef]
        : null,
    },
    envInventory: {
      run: Boolean(envMatch),
      reason: envMatch
        ? `triggered by ${envMatch}`
        : "no env inventory or runtime source files changed",
      command: envMatch ? ["pnpm", "env:inventory:check"] : null,
    },
    ratchets,
  };
}

export function computePreflightPlan({
  rootDir = DEFAULT_REPO_ROOT,
  changedFiles = [],
  existingFiles = undefined,
  baseRef = "HEAD",
  mergeBase = "HEAD",
  workspace = undefined,
  workers = resolveLocalMaxWorkers(),
  platform = process.platform,
  maxChars = undefined,
  exists = fs.existsSync,
  readFile = fs.readFileSync,
  readdir = fs.readdirSync,
} = {}) {
  const normalizedChanged = [
    ...new Set(changedFiles.map(normalizeRepoPath).filter(Boolean)),
  ].sort(compareCodepoint);
  const existingSet = new Set(
    existingFiles !== undefined
      ? existingFiles.map(normalizeRepoPath).filter(Boolean)
      : normalizedChanged.filter((rel) => exists(path.join(rootDir, rel))),
  );

  let resolvedWorkspace = workspace;
  if (!resolvedWorkspace) {
    try {
      resolvedWorkspace = readWorkspace(rootDir);
    } catch {
      resolvedWorkspace = {};
    }
  }

  let checkPlanResult;
  try {
    checkPlanResult = planChecks(normalizedChanged, resolvedWorkspace);
  } catch (error) {
    checkPlanResult = {
      ...planChecks("ALL", {}),
      reason: `could not compute check-plan (${String(error instanceof Error ? error.message : error).trim()})`,
    };
  }

  const localMakeTargets = formatPlan(checkPlanResult, "make")
    .split(" ")
    .filter(Boolean);
  const ciKeys = checkPlanResult.selected
    .filter((entry) => entry.ci)
    .map((entry) => entry.ci);

  // Longest directory prefix wins so nested workspaces match accurately.
  const workspaceEntries = Object.entries(resolvedWorkspace)
    .map(([name, info]) => ({
      name,
      directory: normalizeRepoPath(info.directory),
    }))
    .sort((a, b) => b.directory.length - a.directory.length);

  const buckets = new Map();
  const addToBucket = (key, name, directory, file) => {
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = { name, directory, changedFiles: [] };
      buckets.set(key, bucket);
    }
    bucket.changedFiles.push(file);
  };

  for (const rel of normalizedChanged) {
    const owner = findOwningWorkspace(rel, workspaceEntries);
    if (owner) {
      addToBucket(owner.directory, owner.name, owner.directory, rel);
      continue;
    }
    if (rel.startsWith("contracts/")) {
      addToBucket("contracts", "<contracts>", "contracts", rel);
      continue;
    }
    if (
      rel.startsWith("scripts/") ||
      rel.startsWith("e2e/") ||
      rel === "vitest.config.ts"
    ) {
      addToBucket(".", "<root>", ".", rel);
    }
  }

  const jsTargets = [];
  for (const directory of [...buckets.keys()].sort(compareCodepoint)) {
    const bucket = buckets.get(directory);
    const bucketFiles = [...new Set(bucket.changedFiles)].sort(
      compareCodepoint,
    );
    const existingBucketFiles = bucketFiles.filter((f) => existingSet.has(f));

    const lintFiles = existingBucketFiles.filter((f) => {
      if (f.startsWith("skills/builtin/")) return false;
      const ext = path.posix.extname(f).toLowerCase();
      return LINTABLE_EXTENSIONS.has(ext);
    });

    const manifest = readPackageManifestSafe(rootDir, directory, readFile);
    const hasTypecheckScript =
      directory !== "." && Boolean(manifest?.scripts?.typecheck);
    const touchesTypecheckInput = bucketFiles.some((f) => {
      const ext = path.posix.extname(f).toLowerCase();
      const base = path.posix.basename(f);
      return (
        TYPECHECK_TRIGGER_EXTENSIONS.has(ext) ||
        base === "package.json" ||
        /^tsconfig(?:\..+)?\.json$/i.test(base)
      );
    });
    const typecheck = hasTypecheckScript && touchesTypecheckInput;

    const directTestFiles = findColocatedTests(bucketFiles, {
      rootDir,
      exists,
    });
    const relatedSourceFiles = existingBucketFiles.filter((f) => {
      if (TEST_FILE_PATTERN.test(f)) return false;
      const ext = path.posix.extname(f).toLowerCase();
      return LINTABLE_EXTENSIONS.has(ext);
    });

    const vitestScope = resolveVitestScopeForBucket(
      directory,
      bucketFiles,
      rootDir,
      exists,
    );

    const vitestInputFiles = [
      ...new Set([...relatedSourceFiles, ...directTestFiles]),
    ]
      .filter((f) => existingSet.has(f) || exists(path.join(rootDir, f)))
      .sort(compareCodepoint);

    const toCwdRelative = (rel) =>
      vitestScope.vitestCwd === "."
        ? rel
        : path.posix.relative(vitestScope.vitestCwd, rel);

    const vitestRelInputs = vitestInputFiles.map(toCwdRelative);
    const vitestChunks = vitestScope.vitestConfig
      ? chunkArgsByLength(vitestRelInputs, {
          platform,
          maxChars,
          baseLength: 160,
        })
      : [];

    const lintChunks = chunkArgsByLength(lintFiles, {
      platform,
      maxChars,
      baseLength: 120,
    });

    jsTargets.push({
      name: bucket.name,
      directory,
      vitestConfig: vitestScope.vitestConfig,
      vitestCwd: vitestScope.vitestCwd,
      vitestDir: vitestScope.vitestDir,
      changedFiles: bucketFiles,
      lintFiles,
      lintChunks,
      typecheck,
      directTestFiles,
      relatedSourceFiles,
      vitestChunks,
    });
  }

  const goTargets = computeGoTargets(normalizedChanged, {
    rootDir,
    exists,
    readdir,
    platform,
    maxChars,
  });

  const gates = computeHygieneGates({
    changedFiles: normalizedChanged,
    baseRef,
    rootDir,
    exists,
  });

  const activeGateCount = Object.values(gates).filter((g) => g.run).length;
  const directTestCount = jsTargets.reduce(
    (sum, t) => sum + t.directTestFiles.length,
    0,
  );
  const relatedSourceCount = jsTargets.reduce(
    (sum, t) => sum + t.relatedSourceFiles.length,
    0,
  );
  const goPackageCount = goTargets.reduce(
    (sum, g) => sum + g.packages.length,
    0,
  );

  return {
    rootDir,
    baseRef,
    mergeBase,
    workers,
    changedFiles: normalizedChanged,
    checkPlan: {
      all: Boolean(checkPlanResult.all),
      reason: checkPlanResult.reason ?? null,
      makeTargets: localMakeTargets,
      ciKeys,
    },
    gates,
    jsTargets,
    goTargets,
    summary: {
      changedFileCount: normalizedChanged.length,
      affectedWorkspaceCount: jsTargets.length,
      directTestCount,
      relatedSourceCount,
      goModuleCount: goTargets.length,
      goPackageCount,
      activeGateCount,
      checkPlanTargetCount: localMakeTargets.length,
    },
  };
}

function padRight(value, width) {
  const text = String(value);
  return text.length >= width
    ? text
    : `${text}${" ".repeat(width - text.length)}`;
}

function formatTable(headers, rows) {
  const widths = headers.map((header, idx) =>
    Math.max(
      header.length,
      ...rows.map((row) => String(row[idx] ?? "").length),
    ),
  );
  const headerLine = headers.map((h, i) => padRight(h, widths[i])).join("  ");
  const separator = widths.map((w) => "-".repeat(w)).join("  ");
  const body = rows.map((row) =>
    row.map((cell, i) => padRight(cell ?? "", widths[i])).join("  "),
  );
  return [headerLine, separator, ...body].join("\n");
}

export function formatTargetsReport(plan) {
  const shortBase = plan.mergeBase ? plan.mergeBase.slice(0, 10) : "none";
  const workerText =
    plan.workers.workers === undefined
      ? `ci-default (${plan.workers.source})`
      : `${plan.workers.workers} (${plan.workers.source})`;

  const lines = [
    `Preflight Target Plan (base: ${plan.baseRef} @ ${shortBase})`,
    `Changed files: ${plan.summary.changedFileCount} | Local maxWorkers: ${workerText} | Unified ratchets: ${plan.gates.ratchets.unifiedAvailable ? "available" : "fallback"}`,
    "",
  ];

  if (plan.jsTargets.length > 0) {
    lines.push("Affected JS/TS Workspaces:");
    const rows = plan.jsTargets.map((t) => [
      `${t.name} (${t.directory})`,
      String(t.changedFiles.length),
      String(t.lintFiles.length),
      t.typecheck ? "yes" : "no",
      String(t.directTestFiles.length),
      String(t.relatedSourceFiles.length),
    ]);
    lines.push(
      formatTable(
        [
          "Workspace",
          "Changed",
          "Lint",
          "Typecheck",
          "Direct Tests",
          "Related Src",
        ],
        rows,
      ),
    );
    lines.push("");
  } else {
    lines.push("Affected JS/TS Workspaces: none", "");
  }

  const allDirectTests = plan.jsTargets.flatMap((t) => t.directTestFiles);
  if (allDirectTests.length > 0) {
    lines.push("Direct / Colocated Vitest Targets:");
    for (const testFile of allDirectTests) {
      lines.push(`  - ${testFile}`);
    }
    lines.push("");
  }

  if (plan.goTargets.length > 0) {
    lines.push("Affected Go Modules:");
    const rows = plan.goTargets.map((g) => [
      g.moduleDir,
      g.packages.join(", "),
      String(g.changedFiles.length),
    ]);
    lines.push(formatTable(["Module", "Packages", "Changed"], rows));
    lines.push("");
  } else {
    lines.push("Affected Go Modules: none", "");
  }

  lines.push("Repository & Ratchet Gates:");
  for (const [name, gate] of Object.entries(plan.gates)) {
    const tag = gate.run ? "RUN " : "SKIP";
    lines.push(`  [${tag}] ${padRight(name, 20)} ${gate.reason}`);
  }
  lines.push("");

  const checkPlanLabel = plan.checkPlan.all
    ? `ALL (${plan.checkPlan.reason ?? "global path changed"})`
    : "diff-scoped";
  lines.push(`check-plan Routing (${checkPlanLabel}):`);
  lines.push(
    `  make targets: ${plan.checkPlan.makeTargets.length > 0 ? plan.checkPlan.makeTargets.join(", ") : "none"}`,
  );
  lines.push(
    `  ci keys:      ${plan.checkPlan.ciKeys.length > 0 ? plan.checkPlan.ciKeys.join(", ") : "none"}`,
  );

  return `${lines.join("\n")}\n`;
}

export function isProcessAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

export function resolveGitCommonDir(
  rootDir = DEFAULT_REPO_ROOT,
  { git = createGitRunner(rootDir) } = {},
) {
  const raw = tryGit(git, ["rev-parse", "--git-common-dir"]);
  if (raw) {
    return path.resolve(rootDir, raw);
  }
  return rootDir;
}

export function resolveDefaultLockDir(
  rootDir = DEFAULT_REPO_ROOT,
  { git = createGitRunner(rootDir) } = {},
) {
  const commonDir = resolveGitCommonDir(rootDir, { git });
  const isGitDir =
    path.basename(commonDir) === ".git" ||
    fs.existsSync(path.join(commonDir, "HEAD"));
  return path.join(commonDir, isGitDir ? LOCK_DIR_NAME : `.${LOCK_DIR_NAME}`);
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function readLockOwner(lockDir) {
  const ownerPath = path.join(lockDir, LOCK_OWNER_FILE);
  try {
    const parsed = JSON.parse(fs.readFileSync(ownerPath, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

function inspectLockStaleness(
  lockDir,
  { nowMs, staleMs, missingOwnerGraceMs, hostname, isAlive },
) {
  const owner = readLockOwner(lockDir);
  if (owner) {
    const acquiredAtMs = Number(owner.acquiredAtMs);
    const expiresAtMs = Number(owner.expiresAtMs);
    if (Number.isFinite(expiresAtMs) && nowMs > expiresAtMs) {
      return { stale: true, reason: "lease expired", owner };
    }
    if (Number.isFinite(acquiredAtMs) && nowMs - acquiredAtMs > staleMs) {
      return { stale: true, reason: "lock age exceeded staleMs", owner };
    }
    if (
      owner.host === hostname &&
      Number.isSafeInteger(owner.pid) &&
      owner.pid > 0 &&
      !isAlive(owner.pid)
    ) {
      return {
        stale: true,
        reason: `owner pid ${owner.pid} is no longer running`,
        owner,
      };
    }
    return { stale: false, reason: "active", owner };
  }

  let stat;
  try {
    stat = fs.statSync(lockDir);
  } catch (error) {
    if (error?.code === "ENOENT") {
      return { stale: true, reason: "lock disappeared", owner: null };
    }
    return { stale: false, reason: "unreadable lock dir", owner: null };
  }
  if (nowMs - stat.mtimeMs > missingOwnerGraceMs) {
    return {
      stale: true,
      reason: "missing or corrupt owner metadata",
      owner: null,
    };
  }
  return { stale: false, reason: "initializing", owner: null };
}

const SYNC_WAIT_BUFFER = new Int32Array(new SharedArrayBuffer(4));

function sleepSyncBrief(ms) {
  try {
    Atomics.wait(SYNC_WAIT_BUFFER, 0, 0, ms);
  } catch {
    // Fallback if Atomics.wait is unavailable.
  }
}

function withReclaimMutex(
  lockDir,
  {
    nowMs = Date.now(),
    reclaimLockStaleMs = DEFAULT_RECLAIM_LOCK_STALE_MS,
    maxAttempts = 1,
    retryDelayMs = 5,
  } = {},
  fn,
) {
  const reclaimLockDir = `${lockDir}.reclaim`;
  let acquired = false;

  for (let attempt = 0; attempt < Math.max(1, maxAttempts); attempt += 1) {
    try {
      fs.mkdirSync(reclaimLockDir);
      acquired = true;
      break;
    } catch (error) {
      if (error?.code !== "EEXIST") return { acquired: false, result: false };
      let clearedStale = false;
      try {
        const stat = fs.statSync(reclaimLockDir);
        if (nowMs - stat.mtimeMs > reclaimLockStaleMs) {
          const staleQuarantine = `${reclaimLockDir}.stale.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
          try {
            fs.renameSync(reclaimLockDir, staleQuarantine);
            fs.rmSync(staleQuarantine, { recursive: true, force: true });
            clearedStale = true;
          } catch {
            // Another process won the stale reclaim-mutex cleanup.
          }
        }
      } catch (statErr) {
        if (statErr?.code === "ENOENT") {
          clearedStale = true;
        }
      }
      if (clearedStale) {
        try {
          fs.mkdirSync(reclaimLockDir);
          acquired = true;
          break;
        } catch {
          // Contended again; fall through to retry or exit.
        }
      }
      if (attempt + 1 < maxAttempts) {
        sleepSyncBrief(retryDelayMs);
      }
    }
  }

  if (!acquired) return { acquired: false, result: false };
  try {
    return { acquired: true, result: fn() };
  } finally {
    try {
      fs.rmSync(reclaimLockDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup failure; stale threshold recovers abandoned dirs.
    }
  }
}

export function reclaimStaleLockDir(
  lockDir,
  expectedToken = null,
  {
    nowMs = Date.now(),
    missingOwnerGraceMs = DEFAULT_MISSING_OWNER_GRACE_MS,
    reclaimLockStaleMs = DEFAULT_RECLAIM_LOCK_STALE_MS,
  } = {},
) {
  const verifyStillReclaimable = () => {
    const current = readLockOwner(lockDir);
    if (expectedToken !== null) {
      return Boolean(current && current.token === expectedToken);
    }
    if (current !== null) {
      return false;
    }
    let stat;
    try {
      stat = fs.statSync(lockDir);
    } catch (error) {
      return error?.code === "ENOENT";
    }
    return nowMs - stat.mtimeMs > missingOwnerGraceMs;
  };

  const guarded = withReclaimMutex(
    lockDir,
    { nowMs, reclaimLockStaleMs, maxAttempts: 1 },
    () => {
      if (!verifyStillReclaimable()) {
        return false;
      }
      const quarantine = `${lockDir}.stale.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
      try {
        fs.renameSync(lockDir, quarantine);
        fs.rmSync(quarantine, { recursive: true, force: true });
        return true;
      } catch (error) {
        if (error?.code === "ENOENT") return true;
        // Windows fallback when rename fails transiently due to scanner handle:
        // re-verify strict token/orphan invariant inside reclaim mutex before rmSync.
        if (!verifyStillReclaimable()) {
          return false;
        }
        try {
          fs.rmSync(lockDir, { recursive: true, force: true });
          return true;
        } catch {
          return false;
        }
      }
    },
  );
  return Boolean(guarded.acquired && guarded.result);
}

export function releasePreflightLock(
  handle,
  {
    nowMs = Date.now(),
    reclaimLockStaleMs = DEFAULT_RECLAIM_LOCK_STALE_MS,
  } = {},
) {
  if (!handle || handle.released) return false;
  handle.released = true;
  if (!handle.token) return false;

  const guarded = withReclaimMutex(
    handle.lockDir,
    { nowMs, reclaimLockStaleMs, maxAttempts: 10, retryDelayMs: 5 },
    () => {
      const current = readLockOwner(handle.lockDir);
      if (!current || current.token !== handle.token) {
        return false;
      }
      try {
        fs.rmSync(handle.lockDir, { recursive: true, force: true });
        return true;
      } catch {
        return false;
      }
    },
  );
  return Boolean(guarded.acquired && guarded.result);
}

/**
 * Acquires a cross-worktree exclusive directory lock under `.git`'s common dir.
 * Uses atomic `mkdirSync` plus owner metadata and stale-lock reclamation so
 * concurrent local agents serialize heavy preflight runs without deadlocking
 * after crashed processes.
 */
export async function acquirePreflightLock({
  lockDir,
  rootDir = DEFAULT_REPO_ROOT,
  timeoutMs = DEFAULT_LOCK_TIMEOUT_MS,
  staleMs = DEFAULT_LOCK_STALE_MS,
  pollIntervalMs = DEFAULT_LOCK_POLL_MS,
  missingOwnerGraceMs = DEFAULT_MISSING_OWNER_GRACE_MS,
  hostname = os.hostname(),
  pid = process.pid,
  now = () => Date.now(),
  sleep = defaultSleep,
  isAlive = isProcessAlive,
  onWait = null,
} = {}) {
  const targetDir = lockDir ?? resolveDefaultLockDir(rootDir);
  fs.mkdirSync(path.dirname(targetDir), { recursive: true });

  const waitStartMs = now();
  let reclaimedStale = false;
  let notifiedWait = false;

  while (true) {
    const attemptNow = now();
    try {
      fs.mkdirSync(targetDir);
      const token = crypto.randomBytes(12).toString("hex");
      const owner = {
        pid,
        host: hostname,
        worktree: rootDir,
        token,
        acquiredAtMs: attemptNow,
        acquiredAtIso: new Date(attemptNow).toISOString(),
        expiresAtMs: attemptNow + staleMs,
      };
      const ownerPath = path.join(targetDir, LOCK_OWNER_FILE);
      const tmpOwner = `${ownerPath}.${pid}.${token}.tmp`;
      try {
        fs.writeFileSync(
          tmpOwner,
          `${JSON.stringify(owner, null, 2)}\n`,
          "utf8",
        );
        fs.renameSync(tmpOwner, ownerPath);
      } catch (writeErr) {
        try {
          fs.rmSync(tmpOwner, { force: true });
        } catch {
          // Ignore cleanup failure while unwinding.
        }
        try {
          fs.rmSync(targetDir, { recursive: true, force: true });
        } catch {
          // Ignore cleanup failure while unwinding.
        }
        throw writeErr;
      }

      const handle = {
        lockDir: targetDir,
        token,
        owner,
        waitedMs: Math.max(0, attemptNow - waitStartMs),
        reclaimedStale,
        released: false,
        release() {
          return releasePreflightLock(handle);
        },
      };
      return handle;
    } catch (error) {
      if (error?.code !== "EEXIST") {
        throw error;
      }
    }

    const inspection = inspectLockStaleness(targetDir, {
      nowMs: attemptNow,
      staleMs,
      missingOwnerGraceMs,
      hostname,
      isAlive,
    });

    if (inspection.stale) {
      const reclaimed = reclaimStaleLockDir(
        targetDir,
        inspection.owner?.token ?? null,
        {
          nowMs: attemptNow,
          missingOwnerGraceMs,
        },
      );
      if (reclaimed) {
        reclaimedStale = true;
        continue;
      }
    }

    if (attemptNow - waitStartMs >= timeoutMs) {
      const holderDesc = inspection.owner
        ? `pid ${inspection.owner.pid} on ${inspection.owner.host} (worktree: ${inspection.owner.worktree})`
        : "unknown holder";
      throw new Error(
        `Timed out after ${timeoutMs}ms waiting for preflight lock "${targetDir}" held by ${holderDesc}. Pass --no-lock to bypass.`,
      );
    }

    if (!notifiedWait && typeof onWait === "function") {
      notifiedWait = true;
      onWait({
        lockDir: targetDir,
        owner: inspection.owner,
        reason: inspection.reason,
      });
    }

    await sleep(pollIntervalMs);
  }
}

function resolveNodeBinScript(rootDir, cwd, candidates) {
  for (const base of [cwd, rootDir]) {
    for (const rel of candidates) {
      const full = path.join(base, rel);
      if (fs.existsSync(full)) return full;
    }
  }
  return null;
}

function buildPnpmInvocation(args) {
  const npmExecPath = process.env.npm_execpath;
  if (npmExecPath && fs.existsSync(npmExecPath)) {
    if (/\.(?:c?js|mjs)$/i.test(npmExecPath)) {
      return {
        command: process.execPath,
        args: [npmExecPath, ...args],
        shell: false,
      };
    }
    if (process.platform === "win32" && /\.exe$/i.test(npmExecPath)) {
      return { command: npmExecPath, args, shell: false };
    }
  }
  if (process.platform === "win32") {
    return {
      command: process.env.ComSpec || "cmd.exe",
      args: ["/d", "/s", "/c", "pnpm", ...args],
      shell: false,
    };
  }
  return { command: "pnpm", args, shell: false };
}

function defaultRunStep({
  command,
  args,
  cwd,
  env,
  shell = false,
  quiet = false,
}) {
  const start = Date.now();
  const res = spawnSync(command, args, {
    cwd,
    env,
    shell,
    stdio: quiet ? ["ignore", "pipe", "pipe"] : "inherit",
    windowsHide: true,
    encoding: "utf8",
  });
  const durationMs = Date.now() - start;
  if (res.error) {
    return {
      ok: false,
      exitCode: 1,
      durationMs,
      error: res.error.message,
      stdout: res.stdout ?? "",
      stderr: res.stderr ?? "",
    };
  }
  const exitCode = res.status ?? 1;
  return {
    ok: exitCode === 0,
    exitCode,
    durationMs,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
}

function appendNodeOption(existing, flag) {
  const current = String(existing ?? "").trim();
  if (!current) return flag;
  if (current.includes(flag)) return current;
  return `${current} ${flag}`;
}

function appendMaxOldSpaceSizeIfUnset(existing, megabytes) {
  const current = String(existing ?? "").trim();
  if (/(?:^|\s)--max-old-space-size(?:=|\s|$)/.test(current)) {
    return current;
  }
  return appendNodeOption(current, `--max-old-space-size=${megabytes}`);
}

export function resolveRatchetsCommand({
  mode = "check",
  rootDir = DEFAULT_REPO_ROOT,
  baseRef = undefined,
  json = false,
  exists = fs.existsSync,
} = {}) {
  const unifiedPath = "scripts/ratchets/run-ratchets.mjs";
  const fallbackPath = "scripts/file-size-ratchet.mjs";
  const unifiedExists = exists(path.join(rootDir, unifiedPath));

  if (unifiedExists) {
    const args = [unifiedPath, mode === "prune" ? "--prune" : "--check"];
    if (baseRef) args.push("--base", baseRef);
    if (json) args.push("--json");
    return {
      mode,
      engine: "unified",
      command: process.execPath,
      args,
      scriptPath: unifiedPath,
    };
  }

  const args = [fallbackPath, mode === "prune" ? "--update" : "--check"];
  if (json) args.push("--json");
  return {
    mode,
    engine: "file-size-fallback",
    command: process.execPath,
    args,
    scriptPath: fallbackPath,
  };
}

export function runRatchetsMode({
  mode = "check",
  rootDir = DEFAULT_REPO_ROOT,
  base = undefined,
  json = false,
  exists = fs.existsSync,
  git = undefined,
  runStep = defaultRunStep,
  logStderr = (msg) => process.stderr.write(msg),
  baseEnv = process.env,
} = {}) {
  let baseRef = base;
  if (!baseRef) {
    try {
      baseRef = resolveBaseRef(rootDir, {
        git: git ?? createGitRunner(rootDir),
      }).baseRef;
    } catch {
      baseRef = undefined;
    }
  }

  const resolved = resolveRatchetsCommand({
    mode,
    rootDir,
    baseRef,
    json,
    exists,
  });

  if (resolved.engine === "file-size-fallback" && !json) {
    const fallbackFlag = mode === "prune" ? "--update" : "--check";
    logStderr(
      `[ratchets] scripts/ratchets/run-ratchets.mjs not found; falling back to scripts/file-size-ratchet.mjs ${fallbackFlag}\n`,
    );
  }

  const outcome = runStep({
    command: resolved.command,
    args: resolved.args,
    cwd: rootDir,
    env: baseEnv,
    shell: false,
    quiet: false,
  });

  return {
    ...resolved,
    ok: Boolean(outcome.ok),
    exitCode: outcome.exitCode ?? (outcome.ok ? 0 : 1),
    durationMs: outcome.durationMs ?? 0,
  };
}

export function buildExecutionSteps(
  plan,
  {
    rootDir = plan.rootDir ?? DEFAULT_REPO_ROOT,
    skipLint = false,
    skipTypecheck = false,
    skipTests = false,
    skipGo = false,
    skipRatchets = false,
    race = false,
    baseEnv = process.env,
  } = {},
) {
  const steps = [];
  const workerCount = plan.workers?.workers;
  const workerEnv = { ...baseEnv };
  if (!plan.workers?.isCi && workerCount !== undefined) {
    workerEnv.LINGER_LOCAL_MAX_WORKERS = String(workerCount);
  }

  // 1. Lightweight repository hygiene and ratchet gates.
  for (const [gateId, gate] of Object.entries(plan.gates)) {
    if (!gate.run || !gate.command) continue;
    if (gateId === "ratchets" && skipRatchets) continue;
    const [bin, ...rest] = gate.command;
    if (bin === "pnpm") {
      const inv = buildPnpmInvocation(rest);
      steps.push({
        id: `gate:${gateId}`,
        label: `gate ${gateId}`,
        cwd: rootDir,
        command: inv.command,
        args: inv.args,
        shell: inv.shell,
        env: workerEnv,
      });
    } else if (bin === "node") {
      steps.push({
        id: `gate:${gateId}`,
        label: `gate ${gateId}`,
        cwd: rootDir,
        command: process.execPath,
        args: rest,
        shell: false,
        env: workerEnv,
      });
    } else {
      steps.push({
        id: `gate:${gateId}`,
        label: `gate ${gateId}`,
        cwd: rootDir,
        command: bin,
        args: rest,
        shell: false,
        env: workerEnv,
      });
    }
  }

  // 2. Affected JS/TS workspaces: changed-file ESLint, typecheck, and Vitest related.
  const eslintScript = resolveNodeBinScript(rootDir, rootDir, [
    "node_modules/eslint/bin/eslint.js",
  ]);
  for (const target of plan.jsTargets) {
    if (!skipLint && target.lintChunks.length > 0) {
      const lintEnv =
        target.directory === "apps/web"
          ? {
              ...workerEnv,
              NODE_OPTIONS: appendMaxOldSpaceSizeIfUnset(
                workerEnv.NODE_OPTIONS,
                WEB_ESLINT_MAX_OLD_SPACE_SIZE_MB,
              ),
            }
          : workerEnv;

      target.lintChunks.forEach((chunk, index) => {
        const suffix =
          target.lintChunks.length > 1
            ? ` [${index + 1}/${target.lintChunks.length}]`
            : "";
        if (eslintScript) {
          steps.push({
            id: `lint:${target.directory}:${index + 1}`,
            label: `lint ${target.name}${suffix}`,
            cwd: rootDir,
            command: process.execPath,
            args: [eslintScript, "--max-warnings=0", ...chunk],
            shell: false,
            env: lintEnv,
          });
        } else {
          const inv = buildPnpmInvocation([
            "exec",
            "eslint",
            "--max-warnings=0",
            ...chunk,
          ]);
          steps.push({
            id: `lint:${target.directory}:${index + 1}`,
            label: `lint ${target.name}${suffix}`,
            cwd: rootDir,
            command: inv.command,
            args: inv.args,
            shell: inv.shell,
            env: lintEnv,
          });
        }
      });
    }

    if (!skipTypecheck && target.typecheck) {
      const inv = buildPnpmInvocation(["--filter", target.name, "typecheck"]);
      steps.push({
        id: `typecheck:${target.directory}`,
        label: `typecheck ${target.name}`,
        cwd: rootDir,
        command: inv.command,
        args: inv.args,
        shell: inv.shell,
        env: workerEnv,
      });
    }

    if (!skipTests && target.vitestConfig && target.vitestChunks.length > 0) {
      const cwdAbs =
        target.vitestCwd === "."
          ? rootDir
          : path.join(rootDir, target.vitestCwd);
      const vitestScript = resolveNodeBinScript(rootDir, cwdAbs, [
        "node_modules/vitest/vitest.mjs",
      ]);
      const configArg =
        target.vitestCwd === "."
          ? target.vitestConfig
          : path.posix.relative(target.vitestCwd, target.vitestConfig);

      const vitestEnv =
        target.directory === "apps/web"
          ? {
              ...workerEnv,
              NODE_OPTIONS: appendNodeOption(
                workerEnv.NODE_OPTIONS,
                "--no-experimental-webstorage",
              ),
            }
          : workerEnv;

      target.vitestChunks.forEach((chunk, index) => {
        const suffix =
          target.vitestChunks.length > 1
            ? ` [${index + 1}/${target.vitestChunks.length}]`
            : "";
        const vitestArgs = [
          "related",
          "--run",
          "--passWithNoTests",
          "--config",
          configArg,
        ];
        if (target.vitestDir) {
          vitestArgs.push("--dir", target.vitestDir);
        }
        if (workerCount !== undefined) {
          vitestArgs.push(`--maxWorkers=${workerCount}`);
        }
        vitestArgs.push(...chunk);

        if (vitestScript) {
          steps.push({
            id: `vitest:${target.directory}:${index + 1}`,
            label: `vitest related ${target.name}${suffix}`,
            cwd: cwdAbs,
            command: process.execPath,
            args: [vitestScript, ...vitestArgs],
            shell: false,
            env: vitestEnv,
          });
        } else {
          const inv = buildPnpmInvocation(["exec", "vitest", ...vitestArgs]);
          steps.push({
            id: `vitest:${target.directory}:${index + 1}`,
            label: `vitest related ${target.name}${suffix}`,
            cwd: cwdAbs,
            command: inv.command,
            args: inv.args,
            shell: inv.shell,
            env: vitestEnv,
          });
        }
      });
    }
  }

  // 3. Affected Go modules: incremental `go test`.
  if (!skipGo) {
    for (const goTarget of plan.goTargets) {
      const moduleAbs =
        goTarget.moduleDir === "."
          ? rootDir
          : path.join(rootDir, goTarget.moduleDir);
      const goEnv = {
        ...workerEnv,
        CGO_ENABLED: race ? "1" : "0",
      };
      if (
        !plan.workers?.isCi &&
        workerCount !== undefined &&
        !goEnv.GOMAXPROCS
      ) {
        goEnv.GOMAXPROCS = String(workerCount);
      }

      goTarget.packageChunks.forEach((chunk, index) => {
        const suffix =
          goTarget.packageChunks.length > 1
            ? ` [${index + 1}/${goTarget.packageChunks.length}]`
            : "";
        const goArgs = ["test", "-trimpath", "-count=1"];
        if (race) goArgs.push("-race");
        if (workerCount !== undefined) {
          goArgs.push("-p", String(workerCount));
        }
        goArgs.push(...chunk);
        steps.push({
          id: `go:${goTarget.moduleDir}:${index + 1}`,
          label: `go test ${goTarget.moduleDir}${suffix}`,
          cwd: moduleAbs,
          command: "go",
          args: goArgs,
          shell: false,
          env: goEnv,
        });
      });
    }
  }

  return steps;
}

export async function executePreflightPlan(
  plan,
  {
    rootDir = plan.rootDir ?? DEFAULT_REPO_ROOT,
    noLock = false,
    lockDir = undefined,
    lockTimeoutMs = DEFAULT_LOCK_TIMEOUT_MS,
    staleLockMs = DEFAULT_LOCK_STALE_MS,
    pollIntervalMs = DEFAULT_LOCK_POLL_MS,
    keepGoing = false,
    quiet = false,
    skipLint = false,
    skipTypecheck = false,
    skipTests = false,
    skipGo = false,
    skipRatchets = false,
    race = false,
    runStep = defaultRunStep,
    logStderr = (msg) => process.stderr.write(msg),
    baseEnv = process.env,
  } = {},
) {
  const steps = buildExecutionSteps(plan, {
    rootDir,
    skipLint,
    skipTypecheck,
    skipTests,
    skipGo,
    skipRatchets,
    race,
    baseEnv,
  });

  if (steps.length === 0) {
    return {
      ok: true,
      steps: [],
      lock: { used: false, waitedMs: 0, reclaimedStale: false },
    };
  }

  let lockHandle = null;
  let cleanupSignals = () => {};
  if (!noLock) {
    lockHandle = await acquirePreflightLock({
      lockDir: lockDir ?? resolveDefaultLockDir(rootDir),
      rootDir,
      timeoutMs: lockTimeoutMs,
      staleMs: staleLockMs,
      pollIntervalMs,
      onWait: ({ owner, lockDir: dir }) => {
        const holder = owner
          ? `pid ${owner.pid} (${owner.worktree})`
          : "another worker";
        logStderr(
          `[preflight] Waiting for local queue lock (${dir}) held by ${holder}...\n`,
        );
      },
    });
    const onSignal = (signal) => {
      lockHandle?.release();
      process.exit(signal === "SIGINT" ? 130 : 143);
    };
    const onExit = () => {
      lockHandle?.release();
    };
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);
    process.once("exit", onExit);
    cleanupSignals = () => {
      process.removeListener("SIGINT", onSignal);
      process.removeListener("SIGTERM", onSignal);
      process.removeListener("exit", onExit);
    };
  }

  const results = [];
  let allOk = true;
  try {
    for (const step of steps) {
      if (!quiet) {
        logStderr(`[preflight] -> ${step.label}\n`);
      }
      const outcome = await runStep({ ...step, quiet });
      results.push({
        id: step.id,
        label: step.label,
        cwd: step.cwd,
        command: [step.command, ...step.args],
        ok: Boolean(outcome.ok),
        exitCode: outcome.exitCode ?? (outcome.ok ? 0 : 1),
        durationMs: outcome.durationMs ?? 0,
        ...(outcome.error ? { error: outcome.error } : {}),
      });
      if (!outcome.ok) {
        allOk = false;
        if (!keepGoing) break;
      }
    }
  } finally {
    cleanupSignals();
    lockHandle?.release();
  }

  return {
    ok: allOk,
    steps: results,
    lock: {
      used: Boolean(lockHandle),
      lockDir: lockHandle?.lockDir ?? null,
      waitedMs: lockHandle?.waitedMs ?? 0,
      reclaimedStale: lockHandle?.reclaimedStale ?? false,
    },
  };
}

export function parseCliArgs(argv) {
  const options = {
    base: undefined,
    rootDir: undefined,
    targets: false,
    dryRun: false,
    ratchetsOnly: false,
    ratchetsPrune: false,
    json: false,
    maxWorkers: undefined,
    noLock: false,
    lockTimeoutMs: DEFAULT_LOCK_TIMEOUT_MS,
    staleLockMs: DEFAULT_LOCK_STALE_MS,
    keepGoing: false,
    skipLint: false,
    skipTypecheck: false,
    skipTests: false,
    skipGo: false,
    skipRatchets: false,
    race: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--") continue;
    const readValue = () => {
      i += 1;
      if (i >= argv.length || !argv[i].trim()) {
        throw new Error(`${arg} requires a value`);
      }
      return argv[i];
    };
    const readPositiveInt = (flagName, raw) => {
      const trimmed = raw.trim();
      if (!/^[1-9]\d*$/.test(trimmed)) {
        throw new Error(
          `${flagName} must be a positive integer (got "${raw}")`,
        );
      }
      const parsed = Number.parseInt(trimmed, 10);
      if (!Number.isSafeInteger(parsed)) {
        throw new Error(`${flagName} exceeds MAX_SAFE_INTEGER (got "${raw}")`);
      }
      return parsed;
    };

    if (arg === "--base") options.base = readValue();
    else if (arg === "--root") options.rootDir = readValue();
    else if (arg === "--targets") options.targets = true;
    else if (arg === "--dry-run") options.dryRun = true;
    else if (arg === "--ratchets-only") options.ratchetsOnly = true;
    else if (arg === "--ratchets-prune") options.ratchetsPrune = true;
    else if (arg === "--json") options.json = true;
    else if (arg === "--max-workers") {
      options.maxWorkers = readPositiveInt(arg, readValue());
    } else if (arg === "--no-lock") options.noLock = true;
    else if (arg === "--lock-timeout-ms") {
      options.lockTimeoutMs = readPositiveInt(arg, readValue());
    } else if (arg === "--stale-lock-ms") {
      options.staleLockMs = readPositiveInt(arg, readValue());
    } else if (arg === "--keep-going") options.keepGoing = true;
    else if (arg === "--skip-lint") options.skipLint = true;
    else if (arg === "--skip-typecheck") options.skipTypecheck = true;
    else if (arg === "--skip-tests") options.skipTests = true;
    else if (arg === "--skip-go") options.skipGo = true;
    else if (arg === "--skip-ratchets") options.skipRatchets = true;
    else if (arg === "--race") options.race = true;
    else if (arg === "--help" || arg === "-h") options.help = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }

  if (options.ratchetsOnly && options.ratchetsPrune) {
    throw new Error("Pass at most one of --ratchets-only or --ratchets-prune");
  }

  return options;
}

const USAGE = [
  "Usage: node scripts/preflight-changed.mjs [options]",
  "",
  "Options:",
  "  --base <ref>             Base git ref (default: auto oldwinter/main -> origin/main -> main)",
  "  --root <dir>             Repository root directory (default: checkout containing this script)",
  "  --targets, --dry-run     Zero-build preview of affected workspaces, tests, Go packages, and gates",
  "  --ratchets-only          Run code-health ratchets (run-ratchets.mjs --check or file-size-ratchet fallback)",
  "  --ratchets-prune         Prune code-health ratchets downward (run-ratchets.mjs --prune or file-size-ratchet --update fallback)",
  "  --json                   Emit structured JSON output",
  "  --max-workers <n>        Override local worker cap (ignored when CI is set)",
  "  --no-lock                Skip cross-worktree local preflight queue lock",
  "  --lock-timeout-ms <ms>   Maximum time to wait for queue lock (default: 600000)",
  "  --stale-lock-ms <ms>     Stale lock lease threshold in ms (default: 900000)",
  "  --keep-going             Continue remaining steps after a failure",
  "  --skip-lint              Skip changed-file ESLint",
  "  --skip-typecheck         Skip workspace typecheck",
  "  --skip-tests             Skip Vitest related tests",
  "  --skip-go                Skip incremental Go tests",
  "  --skip-ratchets          Skip ratchet check",
  "  --race                   Run incremental Go tests with CGO_ENABLED=1 -race",
  "  -h, --help               Show this help message",
  "",
].join("\n");

async function main() {
  let options;
  try {
    options = parseCliArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(
      `${error instanceof Error ? error.message : String(error)}\n${USAGE}`,
    );
    process.exit(2);
  }

  if (options.help) {
    process.stdout.write(USAGE);
    return;
  }

  const rootDir = path.resolve(options.rootDir ?? DEFAULT_REPO_ROOT);

  if (options.ratchetsOnly || options.ratchetsPrune) {
    const res = runRatchetsMode({
      mode: options.ratchetsPrune ? "prune" : "check",
      rootDir,
      base: options.base,
      json: options.json,
    });
    if (!res.ok) {
      process.exit(res.exitCode || 1);
    }
    return;
  }
  const workers = resolveLocalMaxWorkers({
    env: process.env,
    cliMaxWorkers: options.maxWorkers,
  });

  const changed = collectChangedFiles(rootDir, { base: options.base });
  const plan = computePreflightPlan({
    rootDir,
    changedFiles: changed.files,
    existingFiles: changed.existingFiles,
    baseRef: changed.baseRef,
    mergeBase: changed.mergeBase,
    workers,
  });

  if (options.targets || options.dryRun) {
    if (options.json) {
      process.stdout.write(`${JSON.stringify(plan, null, 2)}\n`);
    } else {
      process.stdout.write(formatTargetsReport(plan));
    }
    return;
  }

  const execution = await executePreflightPlan(plan, {
    rootDir,
    noLock: options.noLock,
    lockTimeoutMs: options.lockTimeoutMs,
    staleLockMs: options.staleLockMs,
    keepGoing: options.keepGoing,
    quiet: options.json,
    skipLint: options.skipLint,
    skipTypecheck: options.skipTypecheck,
    skipTests: options.skipTests,
    skipGo: options.skipGo,
    skipRatchets: options.skipRatchets,
    race: options.race,
  });

  if (options.json) {
    process.stdout.write(`${JSON.stringify({ plan, execution }, null, 2)}\n`);
  } else {
    const passed = execution.steps.filter((s) => s.ok).length;
    const total = execution.steps.length;
    const status = execution.ok ? "PASS" : "FAIL";
    process.stdout.write(
      `\nPreflight ${status}: ${passed}/${total} steps succeeded` +
        (execution.lock.waitedMs > 0
          ? ` (waited ${execution.lock.waitedMs}ms for queue lock)`
          : "") +
        "\n",
    );
  }

  if (!execution.ok) {
    process.exit(1);
  }
}

const isCli =
  Boolean(process.argv[1]) &&
  (import.meta.url === pathToFileURL(process.argv[1]).href ||
    path.resolve(process.argv[1]) === path.resolve(SCRIPT_PATH));

if (isCli) {
  main().catch((error) => {
    process.stderr.write(
      `Preflight error: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exit(1);
  });
}
