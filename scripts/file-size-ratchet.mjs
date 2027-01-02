// G1 Architecture File-Size Ratchet Guard.
// Caps new production source files (.go, .ts, .tsx under apps/ and packages/)
// at 500 LOC, freezes legacy > 500 LOC monoliths with a +50 LOC margin,
// and enforces monotonic downward baseline updates (--update / --prune).

import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";

export const BASELINE_VERSION = 1;
export const NEW_FILE_MAX_LINES = 500;
export const LEGACY_GROWTH_MARGIN = 50;
export const SCAN_ROOTS = Object.freeze(["apps", "packages"]);
export const SOURCE_EXTENSIONS = new Set([".go", ".ts", ".tsx"]);
export const EXEMPT_DIR_SEGMENTS = new Set(
  "node_modules dist build .next out coverage vendor testdata fixtures generated contracts-go __tests__ __mocks__ mocks locales i18n test tests e2e testsupport test-support acceptance benchmarks scripts".split(
    " ",
  ),
);
export const EXEMPT_DIR_PREFIXES = Object.freeze([
  "apps/computer/local-daemon/internal/kitfixture/",
  "apps/computer/local-daemon/internal/platform/readonlygit/gittest/",
  "apps/computer/local-daemon/internal/testgorace/",
  "apps/teamhub/internal/mobilegateway/testserver/",
]);
export const EXEMPT_FILE_PATTERN =
  /(?:_test\.go|_fixture\.go|\.test\.(?:ts|tsx)|\.spec\.(?:ts|tsx)|\.tear\.(?:ts|tsx)|\.system\.ts|\.messages\.(?:ts|tsx)|\.pb\.go|_gen\.go|\.gen\.go|_sql\.go|\.sql\.go|\.d\.ts|\.generated\.ts|(?:^|\/)vitest\.[^/]+\.ts|(?:^|\/)test-support\.tsx?|(?:\.test[.-]helpers?|-test-helpers?|\.(?:test-support|fixtures?)|-test-(?:support|fixtures?|data|runtime)|-fixtures?)\.(?:ts|tsx))$/;
export const GENERATED_HEADER_PATTERN =
  /(?:Code generated\b|DO NOT EDIT\b|@generated\b|\bauto-generated\b)/i;

const RESERVED_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_REPO_ROOT = path.resolve(SCRIPT_DIR, "..");
export const DEFAULT_BASELINE_PATH = path.join(
  SCRIPT_DIR,
  "file-size-ratchet-baseline.json",
);
const GIT_BASE_ARGS = [
  "-c",
  "safe.directory=*",
  "-c",
  "core.quotePath=false",
  "-c",
  "core.excludesFile=",
];
const CLI_USAGE =
  "Usage: node scripts/file-size-ratchet.mjs [--check [--base <ref> [--head <ref>]] [--strict-all] | --prune | --update [--allow-increase]] [--root <dir>] [--baseline <path>] [--json]\n";

export const compareCodepoint = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const isObj = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const errMsg = (e) => (e instanceof Error ? e.message : String(e));
const isInsideRoot = (rootReal, candidateReal) =>
  candidateReal === rootReal ||
  candidateReal.startsWith(
    rootReal.endsWith(path.sep) ? rootReal : `${rootReal}${path.sep}`,
  );

export function buildIsolatedGitEnv(baseEnv = process.env) {
  const env = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    if (key.toUpperCase().startsWith("GIT_")) continue;
    env[key] = value;
  }
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_CONFIG_GLOBAL = process.platform === "win32" ? "NUL" : "/dev/null";
  return env;
}

function isExemptDirPrefix(relDir) {
  const withSlash = relDir.endsWith("/") ? relDir : `${relDir}/`;
  return EXEMPT_DIR_PREFIXES.some((prefix) => withSlash.startsWith(prefix));
}

export function normalizeRepoPath(filePath) {
  const cleaned = String(filePath ?? "")
    .trim()
    .replaceAll("\\", "/");
  if (!cleaned) return "";
  const rel = path.posix.normalize(cleaned).replace(/^(?:\.\/|\/+)/, "");
  return rel === "." ? "" : rel;
}

export function isTargetSourcePath(filePath) {
  const rel = normalizeRepoPath(filePath);
  if (!rel || rel.startsWith("../")) return false;
  const parts = rel.split("/");
  if (parts.length < 2 || !SCAN_ROOTS.includes(parts[0])) return false;
  if (!SOURCE_EXTENSIONS.has(path.posix.extname(rel))) return false;
  return (
    !EXEMPT_DIR_PREFIXES.some((prefix) => rel.startsWith(prefix)) &&
    !parts.slice(1, -1).some((seg) => EXEMPT_DIR_SEGMENTS.has(seg)) &&
    !EXEMPT_FILE_PATTERN.test(rel)
  );
}

// Matches generated banners only inside leading file-header comments (lines 1-10),
// stopping when executable code begins so string literals never exempt files.
export function hasGeneratedHeader(content, maxLines = 10) {
  let inBlock = false;
  let pos = content.startsWith("\uFEFF") ? 1 : 0;
  for (let lineNo = 0; lineNo < maxLines && pos < content.length; lineNo += 1) {
    let end = pos;
    while (end < content.length) {
      const ch = content.charCodeAt(end);
      if (ch === 10 || ch === 13) break;
      end += 1;
    }
    const trimmed = content.slice(pos, end).trim();
    pos =
      content.charCodeAt(end) === 13 && content.charCodeAt(end + 1) === 10
        ? end + 2
        : end + 1;
    if (inBlock) {
      const close = trimmed.indexOf("*/");
      if (
        GENERATED_HEADER_PATTERN.test(
          close >= 0 ? trimmed.slice(0, close) : trimmed,
        )
      ) {
        return true;
      }
      if (close >= 0) {
        inBlock = false;
        if (trimmed.slice(close + 2).trim() !== "") break;
      }
    } else if (trimmed === "") {
      continue;
    } else if (trimmed.startsWith("//")) {
      if (GENERATED_HEADER_PATTERN.test(trimmed.slice(2))) return true;
    } else if (trimmed.startsWith("/*")) {
      const close = trimmed.indexOf("*/", 2);
      if (
        GENERATED_HEADER_PATTERN.test(
          close >= 0 ? trimmed.slice(2, close) : trimmed.slice(2),
        )
      ) {
        return true;
      }
      if (close < 0) inBlock = true;
      else if (trimmed.slice(close + 2).trim() !== "") break;
    } else {
      break;
    }
  }
  return false;
}

export function countLines(content) {
  let end = content.length;
  if (end === 0) return 0;
  const last = content.charCodeAt(end - 1);
  if (last === 10) end -= end > 1 && content.charCodeAt(end - 2) === 13 ? 2 : 1;
  else if (last === 13) end -= 1;
  let lines = 1;
  for (let i = 0; i < end; i += 1) {
    const ch = content.charCodeAt(i);
    if (ch !== 10 && ch !== 13) continue;
    lines += 1;
    if (ch === 13 && i + 1 < end && content.charCodeAt(i + 1) === 10) i += 1;
  }
  return lines;
}

// Strict RFC-8259 duplicate-key check across all JSON objects (CRLF- and escape-safe).
export function parseJsonStrict(text) {
  const parsed = JSON.parse(text);
  let pos = 0;
  const len = text.length;
  const skipWs = () => {
    while (pos < len) {
      const ch = text.charCodeAt(pos);
      if (ch === 32 || ch === 9 || ch === 10 || ch === 13) pos += 1;
      else break;
    }
  };
  const readString = () => {
    const start = pos;
    pos += 1; // opening quote
    while (pos < len) {
      const ch = text.charCodeAt(pos);
      if (ch === 92) {
        pos += 2;
        continue;
      }
      if (ch === 34) {
        pos += 1;
        return JSON.parse(text.slice(start, pos));
      }
      pos += 1;
    }
    throw new Error("Unterminated JSON string");
  };
  const walkValue = () => {
    skipWs();
    const ch = text.charCodeAt(pos);
    if (ch === 123) {
      pos += 1;
      skipWs();
      if (text.charCodeAt(pos) === 125) {
        pos += 1;
        return;
      }
      const seen = new Set();
      while (pos < len) {
        skipWs();
        const key = readString();
        if (seen.has(key))
          throw new Error(`Duplicate JSON key: ${JSON.stringify(key)}`);
        seen.add(key);
        skipWs();
        pos += 1; // ':'
        walkValue();
        skipWs();
        if (text.charCodeAt(pos) === 44) {
          pos += 1;
          continue;
        }
        pos += 1; // '}'
        return;
      }
    } else if (ch === 91) {
      pos += 1;
      skipWs();
      if (text.charCodeAt(pos) === 93) {
        pos += 1;
        return;
      }
      while (pos < len) {
        walkValue();
        skipWs();
        if (text.charCodeAt(pos) === 44) {
          pos += 1;
          continue;
        }
        pos += 1; // ']'
        return;
      }
    } else if (ch === 34) {
      readString();
    } else {
      while (pos < len) {
        const c = text.charCodeAt(pos);
        if (
          c === 44 ||
          c === 125 ||
          c === 93 ||
          c === 32 ||
          c === 9 ||
          c === 10 ||
          c === 13
        ) {
          break;
        }
        pos += 1;
      }
    }
  };
  walkValue();
  return parsed;
}

function validateBaselineKey(rawKey) {
  const parts = typeof rawKey === "string" ? rawKey.split("/") : [];
  if (
    typeof rawKey !== "string" ||
    rawKey.length === 0 ||
    rawKey !== rawKey.trim() ||
    rawKey.includes("\\") ||
    rawKey.includes("\0") ||
    rawKey.startsWith("/") ||
    /^[A-Za-z]:/.test(rawKey) ||
    parts.length < 2 ||
    !SCAN_ROOTS.includes(parts[0]) ||
    parts.some(
      (s) => s === "" || s === "." || s === ".." || RESERVED_KEYS.has(s),
    )
  ) {
    throw new Error(`Invalid baseline path key: ${JSON.stringify(rawKey)}`);
  }
}

export function validateBaseline(raw) {
  if (!isObj(raw)) throw new Error("Baseline must be a JSON object");
  if (raw.version !== BASELINE_VERSION)
    throw new Error(`Unsupported baseline version: ${String(raw.version)}`);
  if (raw.newFileMaxLines !== NEW_FILE_MAX_LINES)
    throw new Error(
      `Baseline newFileMaxLines must equal ${NEW_FILE_MAX_LINES} (got ${String(raw.newFileMaxLines)})`,
    );
  if (raw.legacyGrowthMargin !== LEGACY_GROWTH_MARGIN)
    throw new Error(
      `Baseline legacyGrowthMargin must equal ${LEGACY_GROWTH_MARGIN} (got ${String(raw.legacyGrowthMargin)})`,
    );
  if (!isObj(raw.files)) throw new Error("Baseline files must be an object");
  const files = Object.create(null);
  let prevKey = null;
  for (const [key, count] of Object.entries(raw.files)) {
    validateBaselineKey(key);
    if (prevKey !== null && compareCodepoint(prevKey, key) >= 0) {
      throw new Error(
        `Baseline keys must be strictly sorted and unique: "${prevKey}" before "${key}"`,
      );
    }
    if (!Number.isSafeInteger(count) || count <= NEW_FILE_MAX_LINES) {
      throw new Error(
        `Baseline line count for "${key}" must be an integer > ${NEW_FILE_MAX_LINES} (got ${String(count)})`,
      );
    }
    prevKey = key;
    files[key] = count;
  }
  return {
    version: BASELINE_VERSION,
    newFileMaxLines: NEW_FILE_MAX_LINES,
    legacyGrowthMargin: LEGACY_GROWTH_MARGIN,
    files,
  };
}

export const formatBaselineJson = (b) =>
  `${JSON.stringify(validateBaseline(b), null, 2)}\n`;
export const loadBaseline = (p = DEFAULT_BASELINE_PATH) =>
  validateBaseline(parseJsonStrict(fs.readFileSync(p, "utf8")));

function validateRootAndScanDirs(rootDir) {
  let rootStat;
  try {
    rootStat = fs.statSync(rootDir);
  } catch (err) {
    throw new Error(
      `Repository root is not accessible: ${rootDir} (${errMsg(err)})`,
      { cause: err },
    );
  }
  if (!rootStat.isDirectory())
    throw new Error(`Repository root is not a directory: ${rootDir}`);
  const rootReal = fs.realpathSync(rootDir);
  const presentRoots = [];
  const verifiedDirs = new Set();
  for (const scanRoot of SCAN_ROOTS) {
    const absRoot = path.join(rootDir, scanRoot);
    let st;
    try {
      st = fs.lstatSync(absRoot);
    } catch (err) {
      if (err?.code === "ENOENT") continue;
      throw err;
    }
    if (st.isSymbolicLink())
      throw new Error(`Scan root must not be a symlink: ${scanRoot}`);
    if (!st.isDirectory())
      throw new Error(`Scan root is not a directory: ${scanRoot}`);
    if (!isInsideRoot(rootReal, fs.realpathSync(absRoot)))
      throw new Error(`Scan root escapes repository root: ${scanRoot}`);
    presentRoots.push(scanRoot);
    verifiedDirs.add(scanRoot);
  }
  if (presentRoots.length === 0) {
    throw new Error(
      `Repository root contains neither apps/ nor packages/: ${rootDir}`,
    );
  }
  return { rootReal, presentRoots, verifiedDirs };
}

function detectDotGit(rootDir) {
  const dotGitPath = path.join(rootDir, ".git");
  let st;
  try {
    st = fs.lstatSync(dotGitPath);
  } catch (err) {
    if (err?.code === "ENOENT") return false;
    throw new Error(
      `Failed to inspect .git at repository root ${rootDir}: ${errMsg(err)}`,
      { cause: err },
    );
  }
  if (st.isSymbolicLink()) {
    throw new Error(`Symlinked .git entry is rejected at ${rootDir}`);
  }
  if (!st.isDirectory() && !st.isFile()) {
    throw new Error(`Unexpected .git entry type at ${rootDir}`);
  }
  return true;
}

function listGitFilesStrict(rootDir, rootReal, presentRoots) {
  const io = {
    cwd: rootDir,
    encoding: "utf8",
    env: buildIsolatedGitEnv(process.env),
    stdio: ["ignore", "pipe", "ignore"],
    maxBuffer: 64 * 1024 * 1024,
  };
  let top;
  try {
    top = execFileSync(
      "git",
      [...GIT_BASE_ARGS, "rev-parse", "--show-toplevel"],
      io,
    ).trim();
  } catch (err) {
    throw new Error(
      `Git scan failed for repository root ${rootDir} (.git present; refusing filesystem fallback): ${errMsg(err)}`,
      { cause: err },
    );
  }
  if (!top || fs.realpathSync(top) !== rootReal) {
    throw new Error(
      `Git top-level "${top}" does not match repository root "${rootDir}" (.git present; refusing filesystem fallback)`,
    );
  }

  let trackedRaw;
  try {
    trackedRaw = execFileSync(
      "git",
      [...GIT_BASE_ARGS, "ls-files", "-v", "-z", "--", ...SCAN_ROOTS],
      io,
    );
  } catch (err) {
    throw new Error(
      `Git tracked-file scan failed for repository root ${rootDir}: ${errMsg(err)}`,
      { cause: err },
    );
  }
  const discovered = [];
  for (const record of trackedRaw.split("\0")) {
    if (!record) continue;
    const tag = record[0];
    const relPath = record[1] === " " ? record.slice(2) : record;
    if ((tag === "S" || tag === "s") && record[1] === " ") {
      throw new Error(
        `Sparse checkout / skip-worktree entry detected under scan roots: ${relPath}`,
      );
    }
    discovered.push(relPath);
  }

  let othersRaw;
  try {
    othersRaw = execFileSync(
      "git",
      [
        ...GIT_BASE_ARGS,
        "ls-files",
        "-z",
        "--others",
        "--exclude-standard",
        "--",
        ...presentRoots,
      ],
      io,
    );
  } catch (err) {
    throw new Error(
      `Git untracked-file scan failed for repository root ${rootDir}: ${errMsg(err)}`,
      { cause: err },
    );
  }
  for (const relPath of othersRaw.split("\0")) {
    if (relPath) discovered.push(relPath);
  }
  return discovered;
}

function walkFilesystemFiles(rootDir, rootReal, presentRoots) {
  const found = [];
  for (const root of presentRoots) {
    for (const stack = [root]; stack.length > 0; ) {
      const rel = stack.pop();
      for (const e of fs.readdirSync(path.join(rootDir, rel), {
        withFileTypes: true,
      })) {
        const child = `${rel}/${e.name}`;
        const exemptDir =
          e.name === ".git" ||
          EXEMPT_DIR_SEGMENTS.has(e.name) ||
          isExemptDirPrefix(child);
        if (e.isSymbolicLink()) {
          if (exemptDir) continue;
          let targetStat;
          try {
            targetStat = fs.statSync(path.join(rootDir, child));
          } catch {
            continue;
          }
          if (targetStat.isDirectory()) {
            const escaped = !isInsideRoot(
              rootReal,
              fs.realpathSync(path.join(rootDir, child)),
            );
            throw new Error(
              escaped
                ? `Symlink directory ancestor escapes repository root: ${child}`
                : `Symlink directory ancestor rejected: ${child}`,
            );
          }
          continue;
        }
        if (e.isFile()) found.push(child);
        else if (e.isDirectory() && !exemptDir) {
          stack.push(child);
        }
      }
    }
  }
  return found;
}

function listCandidates(rootDir, rootReal, presentRoots, scanMode) {
  let rawFiles;
  if (scanMode === "fs") {
    rawFiles = walkFilesystemFiles(rootDir, rootReal, presentRoots);
  } else {
    const hasDotGit = detectDotGit(rootDir);
    if (scanMode === "git" && !hasDotGit) {
      throw new Error(`Not a git repository root: ${rootDir}`);
    }
    rawFiles = hasDotGit
      ? listGitFilesStrict(rootDir, rootReal, presentRoots)
      : walkFilesystemFiles(rootDir, rootReal, presentRoots);
  }
  const items = rawFiles.map(normalizeRepoPath).filter(Boolean);
  return [...new Set(items)].sort(compareCodepoint);
}

function assertSafeScannedFile(rootDir, rootReal, relPath, verifiedDirs) {
  const parts = relPath.split("/");
  for (let i = 1; i < parts.length; i += 1) {
    const dirRel = parts.slice(0, i).join("/");
    if (verifiedDirs.has(dirRel)) continue;
    const dirAbs = path.join(rootDir, dirRel);
    let st;
    try {
      st = fs.lstatSync(dirAbs);
    } catch (err) {
      if (err?.code === "ENOENT") return null;
      throw err;
    }
    if (st.isSymbolicLink())
      throw new Error(`Symlink directory ancestor rejected: ${dirRel}`);
    if (!st.isDirectory()) return null;
    if (!isInsideRoot(rootReal, fs.realpathSync(dirAbs)))
      throw new Error(`Directory escapes repository root: ${dirRel}`);
    verifiedDirs.add(dirRel);
  }
  const absPath = path.join(rootDir, relPath);
  let fileStat;
  try {
    fileStat = fs.lstatSync(absPath);
  } catch (err) {
    if (err?.code === "ENOENT") return null;
    throw err;
  }
  if (fileStat.isSymbolicLink() || !fileStat.isFile()) return null;
  if (!isInsideRoot(rootReal, fs.realpathSync(absPath)))
    throw new Error(`File escapes repository root: ${relPath}`);
  return absPath;
}

function assertCompleteScanForBaseline(scan, baseline, rootDir) {
  const requiredRoots = [
    ...new Set(Object.keys(baseline.files).map((key) => key.split("/")[0])),
  ].sort(compareCodepoint);
  for (const root of requiredRoots) {
    if (!scan.presentRoots.includes(root)) {
      throw new Error(
        `Required scan root "${root}/" referenced by baseline is missing under ${rootDir}`,
      );
    }
    let count = 0;
    const prefix = `${root}/`;
    for (const relPath of scan.files.keys()) {
      if (relPath.startsWith(prefix)) count += 1;
    }
    if (count === 0) {
      throw new Error(
        `Scan root "${root}/" yielded 0 production source files while baseline references entries under "${root}/"`,
      );
    }
  }
}

export function discoverCandidateFiles(rootDir, { scanMode = "auto" } = {}) {
  const { rootReal, presentRoots } = validateRootAndScanDirs(rootDir);
  return listCandidates(rootDir, rootReal, presentRoots, scanMode);
}

export function scanProductionFiles(rootDir, { scanMode = "auto" } = {}) {
  const { rootReal, presentRoots, verifiedDirs } =
    validateRootAndScanDirs(rootDir);
  const files = new Map();
  let exemptGeneratedCount = 0;
  for (const relPath of listCandidates(
    rootDir,
    rootReal,
    presentRoots,
    scanMode,
  )) {
    if (!isTargetSourcePath(relPath)) continue;
    const absPath = assertSafeScannedFile(
      rootDir,
      rootReal,
      relPath,
      verifiedDirs,
    );
    if (!absPath) continue;
    const content = fs.readFileSync(absPath, "utf8");
    if (hasGeneratedHeader(content)) exemptGeneratedCount += 1;
    else files.set(relPath, countLines(content));
  }
  return {
    files,
    scannedCount: files.size,
    exemptGeneratedCount,
    presentRoots,
  };
}

export function resolveTouchedFiles(
  rootDir,
  baseRef,
  { head = null, gitExec = null } = {},
) {
  const cleanedBase = String(baseRef ?? "").trim();
  if (!cleanedBase) {
    throw new Error("--base requires a non-empty git ref");
  }
  const runGit =
    gitExec ??
    ((args) =>
      execFileSync("git", [...GIT_BASE_ARGS, ...args], {
        cwd: rootDir,
        encoding: "utf8",
        env: buildIsolatedGitEnv(process.env),
        stdio: ["ignore", "pipe", "pipe"],
        maxBuffer: 64 * 1024 * 1024,
      }));

  const targetHead = head ? String(head).trim() : "HEAD";
  let headSha;
  let mergeBase;
  try {
    headSha = runGit([
      "rev-parse",
      "--verify",
      `${targetHead}^{commit}`,
    ]).trim();
    mergeBase = runGit([
      "merge-base",
      `${cleanedBase}^{commit}`,
      `${headSha}^{commit}`,
    ]).trim();
  } catch (err) {
    throw new Error(
      `Failed to resolve git merge-base for --base "${cleanedBase}" (head "${targetHead}"): ${errMsg(err)}`,
      { cause: err },
    );
  }
  if (!mergeBase) {
    throw new Error(
      `Unable to resolve git merge-base for --base "${cleanedBase}" (head "${targetHead}")`,
    );
  }

  const diffArgs = head
    ? [
        "diff",
        "-M",
        "--name-only",
        "--diff-filter=ACMR",
        "-z",
        mergeBase,
        headSha,
      ]
    : ["diff", "-M", "--name-only", "--diff-filter=ACMR", "-z", mergeBase];
  let diffRaw;
  try {
    diffRaw = runGit(diffArgs);
  } catch (err) {
    throw new Error(
      `Failed to compute changed files from --base "${cleanedBase}": ${errMsg(err)}`,
      { cause: err },
    );
  }

  const touchedFiles = new Set();
  for (const raw of diffRaw.split("\0")) {
    const rel = normalizeRepoPath(raw);
    if (rel) touchedFiles.add(rel);
  }

  if (!head) {
    let untrackedRaw;
    try {
      untrackedRaw = runGit([
        "ls-files",
        "-z",
        "--others",
        "--exclude-standard",
      ]);
    } catch (err) {
      throw new Error(
        `Failed to list untracked files under "${rootDir}": ${errMsg(err)}`,
        { cause: err },
      );
    }
    for (const raw of untrackedRaw.split("\0")) {
      const rel = normalizeRepoPath(raw);
      if (rel) touchedFiles.add(rel);
    }
  }

  return {
    base: cleanedBase,
    head: head ? headSha : null,
    mergeBase,
    touchedFiles,
  };
}

/**
 * Resolves the pull-request base ref when running inside a GitHub Actions
 * pull_request context (`GITHUB_BASE_REF` set). Returns `null` outside PR CI
 * (local runs, `push: main`, `schedule`, `merge_group`, `workflow_dispatch`)
 * or when no PR base ref can be resolved (failing closed into strict full-repo
 * checking).
 */
export function resolveCiPrBaseRef(
  rootDir = DEFAULT_REPO_ROOT,
  env = process.env,
  { gitExec = null } = {},
) {
  const rawBaseRef = String(env?.GITHUB_BASE_REF ?? "").trim();
  if (!rawBaseRef) return null;
  const branch = rawBaseRef.replace(/^refs\/heads\//, "").trim();
  if (!branch || branch.startsWith("-")) {
    throw new Error(
      `Invalid GITHUB_BASE_REF value: ${JSON.stringify(rawBaseRef)}`,
    );
  }

  const runGit =
    gitExec ??
    ((args) =>
      execFileSync("git", [...GIT_BASE_ARGS, ...args], {
        cwd: rootDir,
        encoding: "utf8",
        env: buildIsolatedGitEnv(env),
        stdio: ["ignore", "pipe", "pipe"],
        maxBuffer: 8 * 1024 * 1024,
      }));

  const resolveMergeBase = (ref) => {
    try {
      const baseSha = runGit([
        "rev-parse",
        "--verify",
        `${ref}^{commit}`,
      ]).trim();
      if (!baseSha) return null;
      const mergeBase = runGit([
        "merge-base",
        `${baseSha}^{commit}`,
        "HEAD^{commit}",
      ]).trim();
      return mergeBase || null;
    } catch {
      return null;
    }
  };

  const isStrictDescendant = (ancestorSha, descendantSha) => {
    if (!ancestorSha || !descendantSha || ancestorSha === descendantSha) {
      return false;
    }
    try {
      runGit(["merge-base", "--is-ancestor", ancestorSha, descendantSha]);
      return true;
    } catch {
      return false;
    }
  };

  // Probe standard CI & fork remote refs. When both origin/<branch> and
  // oldwinter/<branch> exist (e.g. a fork checkout where origin tracks
  // upstream), prefer whichever merge-base is strictly closer to HEAD,
  // keeping origin/<branch> on ties.
  const remoteCandidates = [
    `origin/${branch}`,
    `oldwinter/${branch}`,
    `refs/remotes/origin/${branch}`,
    `refs/remotes/oldwinter/${branch}`,
  ];
  let bestRemote = null;
  for (const candidate of remoteCandidates) {
    const mergeBase = resolveMergeBase(candidate);
    if (!mergeBase) continue;
    if (!bestRemote || isStrictDescendant(bestRemote.mergeBase, mergeBase)) {
      bestRemote = { ref: candidate, mergeBase };
    }
  }
  if (bestRemote) return bestRemote.ref;

  // Fallback for shallow pull_request merge-commit checkouts (refs/pull/<n>/merge)
  // where remote tracking refs were not fetched: HEAD^1 is the target base branch.
  try {
    const secondParent = runGit([
      "rev-parse",
      "--verify",
      "HEAD^2^{commit}",
    ]).trim();
    if (secondParent && resolveMergeBase("HEAD^1")) {
      return "HEAD^1";
    }
  } catch {
    // HEAD is not a merge commit; continue to local branch fallback.
  }

  // Fallback for local/temporary git repositories with no configured remotes.
  if (resolveMergeBase(`refs/heads/${branch}`)) {
    return `refs/heads/${branch}`;
  }

  return null;
}

export function partitionViolationsByTouched(violations, touchedFiles) {
  if (!touchedFiles) {
    return {
      blocking: violations,
      warnings: [],
      scopeMode: "all",
    };
  }
  const blocking = [];
  const warnings = [];
  for (const violation of violations) {
    const rel = normalizeRepoPath(violation.path);
    if (touchedFiles.has(rel)) {
      blocking.push(violation);
    } else {
      warnings.push({ ...violation, scope: "untouched_baseline_drift" });
    }
  }
  return {
    blocking,
    warnings,
    scopeMode: "pr-touched",
  };
}

export function evaluateFileSizeRatchet(scannedFiles, rawBaseline, opts = {}) {
  const baseline = validateBaseline(rawBaseline);
  const rawPairs =
    scannedFiles instanceof Map ? scannedFiles : Object.entries(scannedFiles);
  const scanned = new Map(
    [...rawPairs].map(([k, v]) => [normalizeRepoPath(k), v]),
  );
  const frozen = new Map(Object.entries(baseline.files));
  const [rawViolations, ratchetDownCandidates] = [[], []];
  for (const p of [...scanned.keys()].sort(compareCodepoint)) {
    const lines = scanned.get(p);
    const baselineLines = frozen.get(p) ?? null;
    const isLegacy = baselineLines !== null;
    const maxLines = isLegacy
      ? baselineLines + baseline.legacyGrowthMargin
      : baseline.newFileMaxLines;
    if (lines > maxLines) {
      const kind = isLegacy
        ? "legacy_file_exceeds_limit"
        : "new_file_exceeds_limit";
      rawViolations.push({
        path: p,
        kind,
        lines,
        baselineLines,
        maxLines,
        overage: lines - maxLines,
      });
    } else if (isLegacy && lines < baselineLines) {
      ratchetDownCandidates.push({ path: p, baselineLines, lines });
    }
  }
  const staleBaselineEntries = [...frozen.keys()]
    .filter((p) => !scanned.has(p))
    .sort(compareCodepoint)
    .map((p) => ({ path: p, baselineLines: frozen.get(p) }));
  const { blocking, warnings, scopeMode } = partitionViolationsByTouched(
    rawViolations,
    opts.touchedFiles ?? null,
  );
  return {
    ok: blocking.length === 0,
    scopeMode,
    scannedCount: scanned.size,
    baselineCount: frozen.size,
    newFileMaxLines: baseline.newFileMaxLines,
    legacyGrowthMargin: baseline.legacyGrowthMargin,
    violations: blocking,
    warnings,
    ratchetDownCandidates,
    staleBaselineEntries,
  };
}

export function checkFileSizeRatchet(opts = {}) {
  const rootDir = opts.rootDir ?? DEFAULT_REPO_ROOT;
  const base = loadBaseline(opts.baselinePath ?? DEFAULT_BASELINE_PATH);
  const strictAll = Boolean(opts.strictAll);
  let touchedInfo = null;
  let touchedFiles = opts.touchedFiles;
  if (touchedFiles === undefined && opts.base) {
    touchedInfo = resolveTouchedFiles(rootDir, opts.base, {
      head: opts.head ?? null,
      gitExec: opts.gitExec ?? null,
    });
    touchedFiles = strictAll ? null : touchedInfo.touchedFiles;
  } else if (strictAll || touchedFiles === undefined) {
    touchedFiles = null;
  }
  const scan = opts.scan ?? scanProductionFiles(rootDir, opts);
  assertCompleteScanForBaseline(scan, base, rootDir);
  return {
    ...evaluateFileSizeRatchet(scan.files, base, { touchedFiles }),
    base: opts.base ?? null,
    mergeBase: opts.mergeBase ?? touchedInfo?.mergeBase ?? null,
    strictAll,
    exemptGeneratedCount: scan.exemptGeneratedCount,
  };
}

export function assertWritableBaselineTarget(
  targetPath,
  lstatFn = fs.lstatSync,
) {
  try {
    const st = lstatFn(targetPath);
    if (st.isSymbolicLink())
      throw new Error(
        `Refusing to write through symlinked baseline: ${targetPath}`,
      );
    if (!st.isFile())
      throw new Error(`Baseline path is not a regular file: ${targetPath}`);
  } catch (err) {
    if (err?.code !== "ENOENT") throw err;
  }
}

export function writeBaselineAtomically(
  targetPath,
  content,
  explicitTmpPath = null,
) {
  assertWritableBaselineTarget(targetPath);
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath =
    explicitTmpPath ??
    path.join(
      dir,
      `.${path.basename(targetPath)}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`,
    );
  let fd = null;
  let created = false;
  try {
    fd = fs.openSync(tmpPath, "wx", 0o644);
    created = true;
    fs.writeFileSync(fd, content, "utf8");
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error while unwinding.
      }
    }
    if (created) {
      try {
        fs.rmSync(tmpPath, { force: true });
      } catch {
        // Preserve the original write or rename error.
      }
    }
    throw err;
  }
}

export function updateFileSizeBaseline(opts = {}) {
  const rootDir = opts.rootDir ?? DEFAULT_REPO_ROOT;
  const baselinePath = opts.baselinePath ?? DEFAULT_BASELINE_PATH;
  const prune = Boolean(opts.prune);
  const allowIncrease = Boolean(opts.allowIncrease);
  if (prune && allowIncrease) {
    throw new Error("--allow-increase cannot be used with --prune");
  }
  assertWritableBaselineTarget(baselinePath);
  const existing = fs.existsSync(baselinePath)
    ? loadBaseline(baselinePath)
    : {
        version: BASELINE_VERSION,
        newFileMaxLines: NEW_FILE_MAX_LINES,
        legacyGrowthMargin: LEGACY_GROWTH_MARGIN,
        files: Object.create(null),
      };
  const scan = opts.scan ?? scanProductionFiles(rootDir, opts);
  assertCompleteScanForBaseline(scan, existing, rootDir);
  const prevMap = new Map(Object.entries(existing.files));
  const nextFiles = Object.create(null);
  const [added, lowered, increased, blockedIncreases] = [[], [], [], []];
  for (const p of [...scan.files.keys()].sort(compareCodepoint)) {
    const currentLines = scan.files.get(p);
    if (currentLines <= NEW_FILE_MAX_LINES) continue;
    const previousLines = prevMap.get(p) ?? null;
    const item = { path: p, previousLines, currentLines };
    if (previousLines === null) {
      if (!allowIncrease) blockedIncreases.push({ ...item, kind: "new_file" });
      if (!prune) {
        added.push(item);
        nextFiles[p] = currentLines;
      }
      continue;
    }
    if (currentLines > previousLines) {
      if (prune) {
        if (currentLines > previousLines + LEGACY_GROWTH_MARGIN) {
          blockedIncreases.push({ ...item, kind: "existing_increased" });
        }
        nextFiles[p] = previousLines;
      } else {
        if (!allowIncrease)
          blockedIncreases.push({ ...item, kind: "existing_increased" });
        increased.push(item);
        nextFiles[p] = currentLines;
      }
      continue;
    }
    if (currentLines < previousLines) lowered.push(item);
    nextFiles[p] = currentLines;
  }
  const removed = [...prevMap.entries()]
    .filter(([p]) => !Object.hasOwn(nextFiles, p))
    .map(([p, previousLines]) => ({
      path: p,
      previousLines,
      currentLines: scan.files.get(p) ?? null,
    }));
  const baseline = {
    version: BASELINE_VERSION,
    newFileMaxLines: NEW_FILE_MAX_LINES,
    legacyGrowthMargin: LEGACY_GROWTH_MARGIN,
    files: nextFiles,
  };
  const ok = blockedIncreases.length === 0;
  if (ok) writeBaselineAtomically(baselinePath, formatBaselineJson(baseline));
  return {
    ok,
    written: ok,
    scannedCount: scan.scannedCount,
    baselineCount: Object.keys(nextFiles).length,
    added,
    lowered,
    increased,
    removed,
    blockedIncreases,
    baseline,
  };
}

export function pruneFileSizeBaseline(opts = {}) {
  if (opts.allowIncrease) {
    throw new Error("--allow-increase cannot be used with --prune");
  }
  return updateFileSizeBaseline({ ...opts, allowIncrease: false, prune: true });
}

function formatFileSizeViolationDetail(v, r) {
  return v.kind === "new_file_exceeds_limit"
    ? `${v.path}: ${v.lines} lines exceeds new-file cap ${v.maxLines} (+${v.overage}). Split logic into cohesive pure sub-modules (<= ${r.newFileMaxLines} lines each).`
    : `${v.path}: ${v.lines} lines exceeds frozen ratchet cap ${v.maxLines} (baseline ${v.baselineLines} + ${r.legacyGrowthMargin}, +${v.overage}). Extract new logic into a pure sub-module instead of growing this monolith.`;
}

export function formatCheckReport(r) {
  const warnings = r.warnings ?? [];
  const warnRows = warnings.map(
    (w) =>
      `  [WARN] ${formatFileSizeViolationDetail(w, r)} (untouched baseline drift; non-blocking in --base PR mode)`,
  );
  if (r.ok) {
    if (warnRows.length === 0) {
      return `file-size-ratchet: PASS (${r.scannedCount} production files scanned, ${r.baselineCount} frozen monoliths in baseline, 0 violations)\n`;
    }
    return `file-size-ratchet: PASS with ${warnRows.length} warning(s) (${r.scannedCount} production files scanned, ${r.baselineCount} frozen monoliths in baseline, 0 blocking violations, ${warnRows.length} untouched baseline drift)\n${warnRows.join("\n")}\n`;
  }
  const rows = r.violations.map(
    (v) => `  - ${formatFileSizeViolationDetail(v, r)}`,
  );
  const warnBlock =
    warnRows.length > 0
      ? `\nNon-blocking warnings (${warnRows.length} untouched baseline drift):\n${warnRows.join("\n")}`
      : "";
  return `file-size-ratchet: FAIL (${r.violations.length} violation(s) across ${r.scannedCount} scanned production files)\n${rows.join("\n")}${warnBlock}\n`;
}

export function formatUpdateReport(r, mode = "update") {
  const isPrune = mode === "prune";
  if (r.ok) {
    const label = isPrune ? "PRUNED" : "UPDATED";
    return `file-size-ratchet: ${label} baseline (${r.baselineCount} frozen monoliths across ${r.scannedCount} production files; lowered=${r.lowered.length}, removed=${r.removed.length}, added=${r.added.length}, increased=${r.increased.length})\n`;
  }
  const rows = r.blockedIncreases.map(
    (x) =>
      `  - ${x.path}: ${x.previousLines === null ? `new monolith ${x.currentLines} lines` : `${x.previousLines} -> ${x.currentLines} lines`}`,
  );
  if (isPrune) {
    return `file-size-ratchet: REFUSED --prune (${r.blockedIncreases.length} baseline violation(s) blocked; --prune only tightens or removes entries and never adds or relaxes limits)\n${rows.join("\n")}\n`;
  }
  return `file-size-ratchet: REFUSED --update (${r.blockedIncreases.length} baseline increase(s) blocked; pass --allow-increase to permit intentionally)\n${rows.join("\n")}\n`;
}

export function parseCliArgs(argv) {
  const opts = {
    mode: "check",
    allowIncrease: false,
    strictAll: false,
    base: null,
    head: null,
    json: false,
    help: false,
    rootDir: DEFAULT_REPO_ROOT,
    baselinePath: DEFAULT_BASELINE_PATH,
  };
  let seenMode = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      const value = i + 1 < argv.length ? argv[i + 1] : "";
      if (!value || value.startsWith("-"))
        throw new Error(`${arg} requires a value`);
      i += 1;
      return value;
    };
    if (arg === "--check" || arg === "--update" || arg === "--prune") {
      const mode = arg.slice(2);
      if (seenMode !== null && seenMode !== mode) {
        if (
          (seenMode === "check" && mode === "update") ||
          (seenMode === "update" && mode === "check")
        ) {
          throw new Error("Cannot combine --check and --update");
        }
        throw new Error(`Cannot combine --${seenMode} and --${mode}`);
      }
      seenMode = mode;
      opts.mode = mode;
    } else if (arg === "--allow-increase") opts.allowIncrease = true;
    else if (arg === "--strict-all") opts.strictAll = true;
    else if (arg === "--base") opts.base = next();
    else if (arg === "--head") opts.head = next();
    else if (arg === "--json") opts.json = true;
    else if (arg === "--help" || arg === "-h") opts.help = true;
    else if (arg === "--root") opts.rootDir = path.resolve(next());
    else if (arg === "--baseline") opts.baselinePath = path.resolve(next());
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (opts.allowIncrease && opts.mode !== "update") {
    throw new Error(
      opts.mode === "prune"
        ? "--allow-increase cannot be used with --prune"
        : "--allow-increase requires --update",
    );
  }
  if (opts.head && !opts.base) {
    throw new Error("--head requires --base");
  }
  if (opts.base && opts.mode !== "check") {
    throw new Error("--base requires --check");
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
    const isPrune = opts.mode === "prune";
    const isUpdate = opts.mode === "update";
    const result = isPrune
      ? pruneFileSizeBaseline(opts)
      : isUpdate
        ? updateFileSizeBaseline(opts)
        : checkFileSizeRatchet(opts);
    const out = opts.json
      ? `${JSON.stringify(result, null, 2)}\n`
      : isPrune || isUpdate
        ? formatUpdateReport(result, opts.mode)
        : formatCheckReport(result);
    (opts.json || result.ok ? io.stdout : io.stderr).write(out);
    return result.ok ? 0 : 1;
  } catch (err) {
    io.stderr.write(`file-size-ratchet: ${errMsg(err)}\n`);
    return stage === "parse" ? 2 : 1;
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  process.exitCode = runCli();
}
