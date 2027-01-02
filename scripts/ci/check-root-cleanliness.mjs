#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import path from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_REPO_ROOT = path.resolve(SCRIPT_DIR, "../..");

/**
 * Exact allowlist of tracked top-level files and directories on oldwinter/main.
 * Keep root-level clutter out of the repository; place new docs under docs/,
 * tools under scripts/, and libraries under packages/ or apps/.
 */
export const ALLOWED_ROOT_ENTRIES = Object.freeze(
  new Set([
    ".agents",
    ".claude",
    ".codex",
    ".dockerignore",
    ".env.example",
    ".gitattributes",
    ".gitguardian.yaml",
    ".github",
    ".gitignore",
    ".golangci.yml",
    ".husky",
    ".node-version",
    ".npmrc",
    ".prettierignore",
    "AGENTS.md",
    "CLAUDE.md",
    "CONTRIBUTING.md",
    "DESIGN.md",
    "GLOSSARY.md",
    "LICENSE",
    "Makefile",
    "NOTICE",
    "README.md",
    "SECURITY.md",
    "apps",
    "assets",
    "contracts",
    "deploy",
    "docker-compose.yml",
    "docs",
    "e2e",
    "e2e.config.ts",
    "e2e.real.config.ts",
    "eslint.config.mjs",
    "evolution",
    "examples",
    "lint-staged.config.mjs",
    "mobile",
    "package.json",
    "packages",
    "patches",
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    "renovate.json",
    "scripts",
    "services",
    "skills",
    "tests",
    "third_party",
    "tsconfig.base.json",
    "vitest.config.ts",
  ]),
);

/**
 * Repository path prefixes where newly committed PR binary media is blocked.
 * Existing historical files remain untouched.
 */
export const PR_MEDIA_GUARDED_PREFIXES = Object.freeze([
  "docs/evidence/",
  "docs/pr-assets/",
]);

/**
 * Binary image/video extensions blocked for new PR additions under
 * PR_MEDIA_GUARDED_PREFIXES. Adjust this constant if policy changes.
 */
export const BLOCKED_PR_MEDIA_EXTENSIONS = Object.freeze([
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".gif",
  ".mp4",
  ".webm",
]);

const GIT_MAX_BUFFER = 64 * 1024 * 1024;
const compareCodepoint = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function normalizeRepoPath(filePath) {
  return String(filePath ?? "")
    .trim()
    .replaceAll("\\", "/")
    .replace(/^\.\//, "")
    .replace(/^\/+/, "");
}

function topLevelEntryName(filePath) {
  const normalized = normalizeRepoPath(filePath);
  if (!normalized) return "";
  const slash = normalized.indexOf("/");
  return slash === -1 ? normalized : normalized.slice(0, slash);
}

function runGit(rootDir, args) {
  try {
    return execFileSync("git", ["-c", "core.quotePath=false", ...args], {
      cwd: rootDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: GIT_MAX_BUFFER,
    });
  } catch (error) {
    const stderr =
      error && typeof error === "object" && "stderr" in error
        ? String(error.stderr ?? "").trim()
        : "";
    const detail =
      stderr || (error instanceof Error ? error.message : String(error));
    throw new Error(`git ${args[0] ?? ""} failed: ${detail}`, { cause: error });
  }
}

function splitNulRecords(raw) {
  return raw.split("\0").filter(Boolean);
}

function resolveDefaultRepoRoot(cwd = process.cwd()) {
  try {
    const top = runGit(cwd, ["rev-parse", "--show-toplevel"]).trim();
    if (top) return path.resolve(top);
  } catch {
    // Fall back to the script's own repository root when invoked outside git.
  }
  return DEFAULT_REPO_ROOT;
}

/**
 * Returns top-level repository entries that are not registered in `allowlist`.
 */
export function findUnexpectedRootEntries(
  entries,
  allowlist = ALLOWED_ROOT_ENTRIES,
) {
  const unexpected = new Set();
  for (const entry of entries) {
    const top = topLevelEntryName(entry);
    if (!top) continue;
    if (!allowlist.has(top)) unexpected.add(top);
  }
  return [...unexpected].sort(compareCodepoint);
}

/**
 * Returns newly added paths under `prefixes` whose file extension (case-
 * insensitive) matches `blockedExtensions`.
 */
export function findBlockedPrMediaAdditions(
  addedPaths,
  {
    prefixes = PR_MEDIA_GUARDED_PREFIXES,
    blockedExtensions = BLOCKED_PR_MEDIA_EXTENSIONS,
  } = {},
) {
  const normalizedPrefixes = prefixes.map((prefix) => {
    const clean = normalizeRepoPath(prefix);
    return clean.endsWith("/") ? clean : `${clean}/`;
  });
  const extSet = new Set(
    [...blockedExtensions].map((ext) => String(ext).toLowerCase()),
  );
  const blocked = new Set();
  for (const rawPath of addedPaths) {
    const rel = normalizeRepoPath(rawPath);
    if (!rel) continue;
    if (!normalizedPrefixes.some((prefix) => rel.startsWith(prefix))) continue;
    const ext = path.posix.extname(rel).toLowerCase();
    if (ext && extSet.has(ext)) blocked.add(rel);
  }
  return [...blocked].sort(compareCodepoint);
}

function listTrackedRootEntriesAtCommit(rootDir, headRef) {
  const raw = runGit(rootDir, ["ls-tree", "-z", "--name-only", headRef]);
  return [...new Set(splitNulRecords(raw).map(topLevelEntryName))].filter(
    Boolean,
  );
}

function listWorktreeRootEntries(rootDir, includeUntracked) {
  const entries = new Set();
  const trackedRaw = runGit(rootDir, ["ls-files", "-z"]);
  for (const file of splitNulRecords(trackedRaw)) {
    const top = topLevelEntryName(file);
    if (top) entries.add(top);
  }
  if (includeUntracked) {
    const untrackedRaw = runGit(rootDir, [
      "ls-files",
      "-z",
      "--others",
      "--exclude-standard",
    ]);
    for (const file of splitNulRecords(untrackedRaw)) {
      const top = topLevelEntryName(file);
      if (top) entries.add(top);
    }
  }
  return [...entries].sort(compareCodepoint);
}

function listAddedMediaCandidates(rootDir, { base, head, prefixes }) {
  const pathspecs = prefixes
    .map((prefix) => normalizeRepoPath(prefix).replace(/\/+$/, ""))
    .filter(Boolean);
  if (pathspecs.length === 0) return [];

  const added = new Set();
  if (head) {
    if (!base) return [];
    const headSha = runGit(rootDir, [
      "rev-parse",
      "--verify",
      `${head}^{commit}`,
    ]).trim();
    const baseTip = runGit(rootDir, [
      "rev-parse",
      "--verify",
      `${base}^{commit}`,
    ]).trim();
    const mergeBase = runGit(rootDir, ["merge-base", baseTip, headSha]).trim();
    if (mergeBase !== headSha) {
      const diffRaw = runGit(rootDir, [
        "diff",
        "-z",
        "--name-only",
        "--no-renames",
        "--diff-filter=A",
        mergeBase,
        headSha,
        "--",
        ...pathspecs,
      ]);
      for (const file of splitNulRecords(diffRaw)) added.add(file);
    }
    return [...added].sort(compareCodepoint);
  }

  if (base) {
    const headSha = runGit(rootDir, [
      "rev-parse",
      "--verify",
      "HEAD^{commit}",
    ]).trim();
    const baseTip = runGit(rootDir, [
      "rev-parse",
      "--verify",
      `${base}^{commit}`,
    ]).trim();
    const mergeBase = runGit(rootDir, ["merge-base", baseTip, headSha]).trim();
    const diffRaw = runGit(rootDir, [
      "diff",
      "-z",
      "--name-only",
      "--no-renames",
      "--diff-filter=A",
      mergeBase,
      "--",
      ...pathspecs,
    ]);
    for (const file of splitNulRecords(diffRaw)) added.add(file);
  } else {
    const cachedRaw = runGit(rootDir, [
      "diff",
      "--cached",
      "-z",
      "--name-only",
      "--no-renames",
      "--diff-filter=A",
      "--",
      ...pathspecs,
    ]);
    for (const file of splitNulRecords(cachedRaw)) added.add(file);
  }

  const untrackedRaw = runGit(rootDir, [
    "ls-files",
    "-z",
    "--others",
    "--exclude-standard",
    "--",
    ...pathspecs,
  ]);
  for (const file of splitNulRecords(untrackedRaw)) added.add(file);
  return [...added].sort(compareCodepoint);
}

/**
 * Checks root directory allowlist compliance and blocks newly added binary
 * media files under `docs/evidence/` and `docs/pr-assets/`.
 */
export function checkRootCleanliness({
  rootDir = resolveDefaultRepoRoot(),
  base = undefined,
  head = undefined,
  allowlist = ALLOWED_ROOT_ENTRIES,
  prefixes = PR_MEDIA_GUARDED_PREFIXES,
  blockedExtensions = BLOCKED_PR_MEDIA_EXTENSIONS,
  includeUntracked = !head,
} = {}) {
  if (head && !base) {
    throw new Error("head requires base to check PR media additions");
  }
  const resolvedRoot = path.resolve(rootDir);
  const rootEntries = head
    ? listTrackedRootEntriesAtCommit(resolvedRoot, head)
    : listWorktreeRootEntries(resolvedRoot, includeUntracked);
  const unexpectedRootEntries = findUnexpectedRootEntries(
    rootEntries,
    allowlist,
  );
  const addedCandidates = listAddedMediaCandidates(resolvedRoot, {
    base,
    head,
    prefixes,
  });
  const blockedMediaAdditions = findBlockedPrMediaAdditions(addedCandidates, {
    prefixes,
    blockedExtensions,
  });

  const violations = [];
  for (const entry of unexpectedRootEntries) {
    violations.push(
      `Unregistered root entry "${entry}" (move it under an existing directory or register intentionally in ALLOWED_ROOT_ENTRIES in scripts/ci/check-root-cleanliness.mjs)`,
    );
  }
  for (const mediaPath of blockedMediaAdditions) {
    violations.push(
      `Blocked new PR binary media "${mediaPath}" (host visual proof on an orphan branch or GitHub PR attachment instead of committing media under docs/evidence/ or docs/pr-assets/)`,
    );
  }

  return {
    ok: violations.length === 0,
    rootDir: resolvedRoot,
    mode: head ? "commit" : "worktree",
    checkedRootEntryCount: rootEntries.length,
    unexpectedRootEntries,
    blockedMediaAdditions,
    violations,
  };
}

export function parseArgs(argv) {
  const options = {
    rootDir: undefined,
    base: undefined,
    head: undefined,
    json: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const nextValue = () => {
      i += 1;
      if (i >= argv.length || !argv[i].trim()) {
        throw new Error(`${arg} requires a value`);
      }
      return argv[i];
    };
    if (arg === "--root") options.rootDir = nextValue();
    else if (arg === "--base") options.base = nextValue();
    else if (arg === "--head") options.head = nextValue();
    else if (arg === "--json") options.json = true;
    else if (arg === "--help" || arg === "-h") options.help = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (!options.help && options.head && !options.base) {
    throw new Error("--head requires --base to check PR media additions");
  }
  return options;
}

const USAGE =
  "Usage: node scripts/ci/check-root-cleanliness.mjs [--root <dir>] [--base <ref>] [--head <ref>] [--json]\n";

function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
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
  try {
    const result = checkRootCleanliness({
      rootDir: options.rootDir ?? resolveDefaultRepoRoot(),
      base: options.base,
      head: options.head,
    });
    if (options.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else if (!result.ok) {
      process.stderr.write(
        "Root cleanliness check failed:\n" +
          result.violations.map((v) => `  - ${v}`).join("\n") +
          "\n",
      );
    } else {
      process.stdout.write(
        `Root cleanliness OK (${result.mode} mode): ${result.checkedRootEntryCount} root entries verified, 0 blocked PR media additions.\n`,
      );
    }
    if (!result.ok) process.exit(1);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`Root cleanliness check error: ${message}\n`);
    process.exit(1);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) main();
