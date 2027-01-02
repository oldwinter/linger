#!/usr/bin/env node
// Diff-scoped anti-slop guard for PR changes (--base <ref>..HEAD / worktree).
// Zero historical noise: inspects only lines added or modified in the diff.
//
// Enforces:
//   1. Production source: blocks newly added oversized functions (> 120 LOC).
//   2. Test files: blocks newly added
//      - real-time sleeps (setTimeout/sleep/waitForTimeout without useFakeTimers)
//      - Go time.Sleep
//      - excessive vi.mock() accumulation (>= 5 per test file)
//      - wall-clock millisecond assertions (e.g. toBeLessThan(3000), < 500 * time.Millisecond)
//   3. Inline documented escape hatch: `// ratchet-ok: <reason>`

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

import {
  buildIsolatedGitEnv,
  compareCodepoint,
  DEFAULT_REPO_ROOT,
  EXEMPT_DIR_PREFIXES,
  EXEMPT_DIR_SEGMENTS,
  EXEMPT_FILE_PATTERN,
  hasGeneratedHeader,
  normalizeRepoPath,
  SCAN_ROOTS,
} from "../file-size-ratchet.mjs";
import {
  EXTRA_EXEMPT_FILE_PATTERN,
  JS_SOURCE_EXTENSIONS,
  stripGoSource,
  stripJsSource,
} from "./sync-io-ratchet.mjs";

export const MAX_NEW_FUNCTION_LINES = 120;
export const MAX_VI_MOCK_PER_FILE = 4;

const ALL_CODE_EXTENSIONS = new Set([".go", ...JS_SOURCE_EXTENSIONS]);
const TEST_FILE_PATTERN =
  /(?:_test\.go|\.(?:test|spec)\.[cm]?[jt]sx?|(?:^|\/)(?:__tests__|tests|e2e)\/.*\.[cm]?[jt]sx?)$/;
const RATCHET_OK_RE = /\/\/\s*ratchet-ok:\s*(.+)$/;
const INVALID_REASON_RE = /^(?:n\/?a|none|todo|tbd|tba|wip|ok|fixme|-+|\.+)$/i;

const JS_REAL_SLEEP_RE = /\b(?:setTimeout|sleep)\s*\(/;
const JS_WAIT_FOR_TIMEOUT_RE = /\bwaitForTimeout\s*\(/;
const JS_FAKE_TIMERS_RE = /\buseFakeTimers\s*\(/;
const JS_VI_MOCK_RE = /\bvi\.mock\s*\(/g;
const GO_TIME_SLEEP_RE = /\btime\.Sleep\s*\(/;

const JS_TIME_CONTEXT_RE =
  /\b(?:Date\.now|performance\.now|hrtime|elapsed(?:Ms|Time)?|duration(?:Ms)?|latency(?:Ms)?|took(?:Ms)?|runtime(?:Ms)?|wall(?:Clock|Time)?|timing|timeMs|msElapsed|startTime|startedAt|startMs|endMs|millis|milliseconds|ms|ttft|delay(?:Ms)?|wait(?:Ms|Time)?)\b/i;
const JS_NON_TIME_SUBJECT_RE =
  /expect\s*\([^)]*\b(?:length|byteLength|size|count|index|indexOf|offset|lines|chars|entries|width|height)\b[^)]*\)/i;
const JS_BOUND_MATCHER_RE =
  /\.\s*(?:toBeLessThan(?:OrEqual)?|toBeGreaterThan(?:OrEqual)?)\s*\(\s*(\d[\d_]*(?:\s*\*\s*\d[\d_]*)?)\s*\)/;
const JS_DIRECT_CLOCK_CMP_RE =
  /(?:Date\.now\s*\(\s*\)|performance\.now\s*\(\s*\))\s*-\s*[^,;)\n]+(?:<|<=|>|>=|\.\s*toBeLessThan|\.\s*toBeGreaterThan)/;

const GO_DURATION_CMP_RE =
  /(?:(?:<|<=|>|>=)\s*(?:\d[\d_.]*\s*\*\s*)?time\.(?:Millisecond|Second|Microsecond)\b|\btime\.(?:Millisecond|Second|Microsecond)\s*(?:<|<=|>|>=)|\btime\.Since\s*\([^)]*\)\s*(?:<|<=|>|>=)|\.(?:Milliseconds|Microseconds|Seconds)\s*\(\s*\)\s*(?:<|<=|>|>=)\s*\d)/;

const JS_CONTROL_KEYWORDS = new Set([
  "if",
  "for",
  "while",
  "switch",
  "catch",
  "with",
  "return",
  "else",
  "do",
  "try",
]);

const GIT_BASE_ARGS = [
  "-c",
  "safe.directory=*",
  "-c",
  "core.quotePath=false",
  "-c",
  "core.excludesFile=",
];
const errMsg = (e) => (e instanceof Error ? e.message : String(e));

export function isProductionDiffTarget(filePath) {
  const rel = normalizeRepoPath(filePath);
  if (!rel || rel.startsWith("../")) return false;
  const parts = rel.split("/");
  if (parts.length < 2 || !SCAN_ROOTS.includes(parts[0])) return false;
  if (!ALL_CODE_EXTENSIONS.has(path.posix.extname(rel))) return false;
  return (
    !EXEMPT_DIR_PREFIXES.some((prefix) => rel.startsWith(prefix)) &&
    !parts.slice(1, -1).some((seg) => EXEMPT_DIR_SEGMENTS.has(seg)) &&
    !EXEMPT_FILE_PATTERN.test(rel) &&
    !EXTRA_EXEMPT_FILE_PATTERN.test(rel)
  );
}

export function isTestDiffTarget(filePath) {
  const rel = normalizeRepoPath(filePath);
  if (!rel || rel.startsWith("../")) return false;
  if (!ALL_CODE_EXTENSIONS.has(path.posix.extname(rel))) return false;
  return TEST_FILE_PATTERN.test(rel);
}

function lineHasValidRatchetOk(line) {
  if (!line) return false;
  const match = RATCHET_OK_RE.exec(line);
  if (!match) return false;
  const reason = match[1].trim();
  return reason.length >= 3 && !INVALID_REASON_RE.test(reason);
}

export function hasRatchetOk(
  rawLines,
  lineNumber,
  { lookback = 1, allowFileHeader = false } = {},
) {
  const idx = lineNumber - 1;
  for (let offset = 0; offset <= lookback; offset += 1) {
    if (idx - offset >= 0 && lineHasValidRatchetOk(rawLines[idx - offset])) {
      return true;
    }
  }
  if (allowFileHeader) {
    const headerLimit = Math.min(10, rawLines.length);
    for (let i = 0; i < headerLimit; i += 1) {
      if (lineHasValidRatchetOk(rawLines[i])) return true;
    }
  }
  return false;
}

/**
 * Parses `git diff -U0 --no-renames` output into a Map of repo-relative path
 * -> Set of 1-indexed added/modified line numbers in the new version of each file.
 */
export function parseUnifiedDiffAddedLines(diffText) {
  const map = new Map();
  let currentFile = null;
  for (const line of String(diffText ?? "").split(/\r?\n/)) {
    if (line.startsWith("+++ ")) {
      const target = line.slice(4).trim();
      if (target === "/dev/null") {
        currentFile = null;
        continue;
      }
      const rel = normalizeRepoPath(
        target.startsWith("b/") ? target.slice(2) : target,
      );
      currentFile = rel || null;
      if (currentFile && !map.has(currentFile)) {
        map.set(currentFile, new Set());
      }
      continue;
    }
    if (!currentFile || !line.startsWith("@@ ")) continue;
    const match = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (!match) continue;
    const start = Number(match[1]);
    const count = match[2] === undefined ? 1 : Number(match[2]);
    if (count <= 0) continue;
    const set = map.get(currentFile);
    for (let ln = start; ln < start + count; ln += 1) {
      set.add(ln);
    }
  }
  return map;
}

function findMatchingBraceLine(codeLines, startLineIdx, startCol) {
  let depth = 0;
  for (let i = startLineIdx; i < codeLines.length; i += 1) {
    const text = codeLines[i];
    const from = i === startLineIdx ? startCol : 0;
    for (let col = from; col < text.length; col += 1) {
      const ch = text[col];
      if (ch === "{") {
        depth += 1;
      } else if (ch === "}") {
        depth -= 1;
        if (depth === 0) return i + 1;
      }
    }
  }
  return -1;
}

function findOpeningBraceForSignature(codeLines, startIdx, maxLookahead = 12) {
  const endIdx = Math.min(codeLines.length, startIdx + maxLookahead);
  let parenDepth = 0;
  let seenParen = false;
  for (let i = startIdx; i < endIdx; i += 1) {
    const text = codeLines[i];
    for (let col = 0; col < text.length; col += 1) {
      const ch = text[col];
      if (ch === "(") {
        parenDepth += 1;
        seenParen = true;
      } else if (ch === ")") {
        parenDepth = Math.max(0, parenDepth - 1);
      } else if (ch === ";" && parenDepth === 0) {
        return null;
      } else if (ch === "{" && parenDepth === 0 && seenParen) {
        return { lineIdx: i, col };
      }
    }
  }
  return null;
}

function findArrowOpeningBrace(codeLines, startIdx, maxLookahead = 12) {
  const endIdx = Math.min(codeLines.length, startIdx + maxLookahead);
  let seenArrow = false;
  for (let i = startIdx; i < endIdx; i += 1) {
    const text = codeLines[i];
    for (let col = 0; col < text.length; col += 1) {
      if (!seenArrow) {
        if (text[col] === "=" && text[col + 1] === ">") {
          seenArrow = true;
          col += 1;
        }
        continue;
      }
      const ch = text[col];
      if (/\s/.test(ch)) continue;
      if (ch === "{") return { lineIdx: i, col };
      return null;
    }
  }
  return null;
}

/**
 * Extracts function/method spans from Go or JS/TS source using stripped code
 * (comments, strings, and regexes blanked) so brace matching is line-exact.
 */
export function extractFunctions(source, relPath) {
  const isGo = normalizeRepoPath(relPath).endsWith(".go");
  const { code } = isGo ? stripGoSource(source) : stripJsSource(source);
  const codeLines = code.split(/\r?\n/);
  const functions = [];

  if (isGo) {
    for (let i = 0; i < codeLines.length; i += 1) {
      const line = codeLines[i];
      const match =
        /^\s*func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)\s*(?:\[[^\]]*\])?\s*\(/.exec(
          line,
        );
      if (!match) continue;
      const brace = findOpeningBraceForSignature(codeLines, i);
      if (!brace) continue;
      const endLine = findMatchingBraceLine(
        codeLines,
        brace.lineIdx,
        brace.col,
      );
      if (endLine === -1) continue;
      functions.push({
        name: match[1],
        startLine: i + 1,
        endLine,
        length: endLine - (i + 1) + 1,
      });
    }
    return functions;
  }

  for (let i = 0; i < codeLines.length; i += 1) {
    const line = codeLines[i];
    let name = null;
    let brace = null;

    const fnDecl =
      /^\s*(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*\(/.exec(
        line,
      );
    if (fnDecl) {
      name = fnDecl[1];
      brace = findOpeningBraceForSignature(codeLines, i);
    } else {
      const arrowDecl =
        /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s+)?(?:\(|[A-Za-z_$][\w$]*\s*=>)/.exec(
          line,
        );
      if (arrowDecl) {
        name = arrowDecl[1];
        brace = findArrowOpeningBrace(codeLines, i);
      } else {
        const methodDecl =
          /^\s*(?:(?:public|private|protected|static|readonly|override|async|get|set)\s+)*([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*\([^)]*\)\s*(?::[^{;]+)?\{/.exec(
            line,
          );
        if (methodDecl && !JS_CONTROL_KEYWORDS.has(methodDecl[1])) {
          name = methodDecl[1];
          brace = { lineIdx: i, col: line.indexOf("{") };
        }
      }
    }

    if (!name || !brace) continue;
    const endLine = findMatchingBraceLine(codeLines, brace.lineIdx, brace.col);
    if (endLine === -1) continue;
    functions.push({
      name,
      startLine: i + 1,
      endLine,
      length: endLine - (i + 1) + 1,
    });
  }

  return functions;
}

export function analyzeProductionDiffFile(relPath, content, addedLines) {
  if (!isProductionDiffTarget(relPath) || hasGeneratedHeader(content)) {
    return [];
  }
  const rawLines = content.split(/\r?\n/);
  const violations = [];
  for (const fn of extractFunctions(content, relPath)) {
    if (fn.length <= MAX_NEW_FUNCTION_LINES) continue;
    let addedInFn = 0;
    for (let ln = fn.startLine; ln <= fn.endLine; ln += 1) {
      if (addedLines.has(ln)) addedInFn += 1;
    }
    const isNewFunction =
      addedLines.has(fn.startLine) && addedInFn / fn.length >= 0.5;
    const addedOverLimit = addedInFn > MAX_NEW_FUNCTION_LINES;
    if (!isNewFunction && !addedOverLimit) continue;
    if (hasRatchetOk(rawLines, fn.startLine, { lookback: 2 })) continue;
    violations.push({
      rule: "diff-oversized-function",
      path: relPath,
      line: fn.startLine,
      name: fn.name,
      length: fn.length,
      maxLines: MAX_NEW_FUNCTION_LINES,
      message: `Newly added function "${fn.name}" is ${fn.length} LOC (max ${MAX_NEW_FUNCTION_LINES} LOC). Extract cohesive helper functions or document a narrow exception with // ratchet-ok: <reason>.`,
    });
  }
  return violations;
}

export function analyzeTestDiffFile(relPath, content, addedLines) {
  if (!isTestDiffTarget(relPath) || addedLines.size === 0) return [];
  const rawLines = content.split(/\r?\n/);
  const isGo = normalizeRepoPath(relPath).endsWith(".go");
  const { code } = isGo ? stripGoSource(content) : stripJsSource(content);
  const codeLines = code.split(/\r?\n/);
  const sortedAdded = [...addedLines].sort((a, b) => a - b);
  const violations = [];

  if (isGo) {
    for (const ln of sortedAdded) {
      const text = codeLines[ln - 1] ?? "";
      if (
        GO_TIME_SLEEP_RE.test(text) &&
        !hasRatchetOk(rawLines, ln, { lookback: 1 })
      ) {
        violations.push({
          rule: "test-go-time-sleep",
          path: relPath,
          line: ln,
          message:
            "Avoid time.Sleep in new/modified Go tests; synchronize with channels, context, or condition helpers (or justify with // ratchet-ok: <reason>).",
        });
      }
      if (
        GO_DURATION_CMP_RE.test(text) &&
        !hasRatchetOk(rawLines, ln, { lookback: 1 })
      ) {
        violations.push({
          rule: "test-wall-clock-assertion",
          path: relPath,
          line: ln,
          message:
            "Avoid wall-clock duration assertions in Go tests; prefer deterministic operation-count or state-transition contracts (or justify with // ratchet-ok: <reason>).",
        });
      }
    }
    return violations;
  }

  const usesFakeTimers = JS_FAKE_TIMERS_RE.test(code);

  // Count total vi.mock( occurrences across the entire file; trigger only when
  // total >= 5 AND at least one vi.mock( is added/modified in this diff.
  let totalViMocks = 0;
  for (const match of code.matchAll(JS_VI_MOCK_RE)) {
    if (match[0].length > 0) totalViMocks += 1;
  }
  let reportedViMock = false;

  for (const ln of sortedAdded) {
    const text = codeLines[ln - 1] ?? "";

    // 1) Real-time sleep: waitForTimeout is always blocked; setTimeout/sleep blocked without useFakeTimers.
    const isWaitForTimeout = JS_WAIT_FOR_TIMEOUT_RE.test(text);
    const isUnfakedSleep =
      !usesFakeTimers &&
      JS_REAL_SLEEP_RE.test(text) &&
      !/\bfunction\s+sleep\s*\(/.test(text);
    if (
      (isWaitForTimeout || isUnfakedSleep) &&
      !hasRatchetOk(rawLines, ln, { lookback: 1 })
    ) {
      violations.push({
        rule: "test-real-sleep",
        path: relPath,
        line: ln,
        message: isWaitForTimeout
          ? "Avoid page.waitForTimeout() fixed sleeps in tests; wait for deterministic UI/network state (or justify with // ratchet-ok: <reason>)."
          : "Avoid setTimeout/sleep in tests without vi.useFakeTimers(); use fake timers or explicit event/Promise gates (or justify with // ratchet-ok: <reason>).",
      });
    }

    // 2) Excessive vi.mock( per file (>= 5)
    if (
      !reportedViMock &&
      totalViMocks > MAX_VI_MOCK_PER_FILE &&
      /\bvi\.mock\s*\(/.test(text) &&
      !hasRatchetOk(rawLines, ln, { lookback: 1, allowFileHeader: true })
    ) {
      reportedViMock = true;
      violations.push({
        rule: "test-excessive-vi-mock",
        path: relPath,
        line: ln,
        count: totalViMocks,
        maxCount: MAX_VI_MOCK_PER_FILE,
        message: `Test file accumulates ${totalViMocks} vi.mock() calls (limit ${MAX_VI_MOCK_PER_FILE}). Test real collaborators behind a clean seam (or justify with // ratchet-ok: <reason>).`,
      });
    }

    // 3) Wall-clock millisecond assertions
    const contextWindow = codeLines.slice(Math.max(0, ln - 3), ln).join("\n");
    const hasDirectClockCmp = JS_DIRECT_CLOCK_CMP_RE.test(text);
    const boundMatch = JS_BOUND_MATCHER_RE.exec(text);
    const hasTimedBound =
      Boolean(boundMatch) &&
      JS_TIME_CONTEXT_RE.test(contextWindow) &&
      !JS_NON_TIME_SUBJECT_RE.test(text);
    if (
      (hasDirectClockCmp || hasTimedBound) &&
      !hasRatchetOk(rawLines, ln, { lookback: 1 })
    ) {
      violations.push({
        rule: "test-wall-clock-assertion",
        path: relPath,
        line: ln,
        message:
          "Avoid wall-clock millisecond assertions in unit/integration tests; assert operation counts or deterministic contracts instead (or justify with // ratchet-ok: <reason>).",
      });
    }
  }

  return violations;
}

export function resolveDiffAddedLines(rootDir, baseRef, opts = {}) {
  const runGit =
    opts.gitExec ??
    ((args) =>
      execFileSync("git", [...GIT_BASE_ARGS, ...args], {
        cwd: rootDir,
        encoding: "utf8",
        env: buildIsolatedGitEnv(process.env),
        stdio: ["ignore", "pipe", "pipe"],
        maxBuffer: 64 * 1024 * 1024,
      }));

  const targetHead = opts.head ?? "HEAD";
  const mergeBase = runGit([
    "merge-base",
    `${baseRef}^{commit}`,
    `${targetHead}^{commit}`,
  ]).trim();
  if (!mergeBase) {
    throw new Error(`Unable to resolve merge-base for ${baseRef}`);
  }

  const diffArgs = opts.head
    ? [
        "diff",
        "-U0",
        "--no-renames",
        "--diff-filter=ACMR",
        mergeBase,
        opts.head,
      ]
    : ["diff", "-U0", "--no-renames", "--diff-filter=ACMR", mergeBase];
  const diffText = runGit(diffArgs);
  const addedByFile = parseUnifiedDiffAddedLines(diffText);

  if (!opts.head) {
    const untrackedRaw = runGit([
      "ls-files",
      "-z",
      "--others",
      "--exclude-standard",
    ]);
    for (const raw of untrackedRaw.split("\0")) {
      const rel = normalizeRepoPath(raw);
      if (!rel || addedByFile.has(rel)) continue;
      if (!isProductionDiffTarget(rel) && !isTestDiffTarget(rel)) continue;
      const abs = path.join(rootDir, rel);
      let content;
      try {
        const st = fs.lstatSync(abs);
        if (st.isSymbolicLink() || !st.isFile()) continue;
        content = fs.readFileSync(abs, "utf8");
      } catch {
        continue;
      }
      const lineCount = content.split(/\r?\n/).length;
      const allLines = new Set();
      for (let ln = 1; ln <= lineCount; ln += 1) allLines.add(ln);
      addedByFile.set(rel, allLines);
    }
  }

  return { mergeBase, addedByFile };
}

export function checkDiffGuards(opts = {}) {
  const rootDir = opts.rootDir ?? DEFAULT_REPO_ROOT;
  if (!opts.base) {
    throw new Error("diff-guards requires --base <ref>");
  }
  const { mergeBase, addedByFile } = resolveDiffAddedLines(
    rootDir,
    opts.base,
    opts,
  );
  const violations = [];
  let scannedProdFiles = 0;
  let scannedTestFiles = 0;

  for (const relPath of [...addedByFile.keys()].sort(compareCodepoint)) {
    const addedLines = addedByFile.get(relPath);
    if (!addedLines || addedLines.size === 0) continue;
    const isProd = isProductionDiffTarget(relPath);
    const isTest = isTestDiffTarget(relPath);
    if (!isProd && !isTest) continue;

    const absPath = path.join(rootDir, relPath);
    let content;
    try {
      const st = fs.lstatSync(absPath);
      if (st.isSymbolicLink() || !st.isFile()) continue;
      content = fs.readFileSync(absPath, "utf8");
    } catch {
      continue;
    }

    if (isProd) {
      scannedProdFiles += 1;
      violations.push(
        ...analyzeProductionDiffFile(relPath, content, addedLines),
      );
    }
    if (isTest) {
      scannedTestFiles += 1;
      violations.push(...analyzeTestDiffFile(relPath, content, addedLines));
    }
  }

  return {
    ok: violations.length === 0,
    base: opts.base,
    mergeBase,
    scannedProdFiles,
    scannedTestFiles,
    violations,
  };
}

export function formatDiffGuardsReport(result) {
  if (result.ok) {
    return `diff-guards: PASS (base=${result.base}, ${result.scannedProdFiles} prod + ${result.scannedTestFiles} test files inspected, 0 violations)\n`;
  }
  const rows = result.violations.map(
    (v) => `  - [${v.rule}] ${v.path}:${v.line} — ${v.message}`,
  );
  return `diff-guards: FAIL (${result.violations.length} violation(s) across ${result.scannedProdFiles} prod + ${result.scannedTestFiles} test files)\n${rows.join("\n")}\n`;
}

const CLI_USAGE =
  "Usage: node scripts/ratchets/diff-guards.mjs --base <ref> [--head <ref>] [--root <dir>] [--json]\n";

export function parseCliArgs(argv) {
  const opts = {
    base: null,
    head: null,
    rootDir: DEFAULT_REPO_ROOT,
    json: false,
    help: false,
  };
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
    if (arg === "--base") opts.base = next();
    else if (arg === "--head") opts.head = next();
    else if (arg === "--root") opts.rootDir = path.resolve(next());
    else if (arg === "--json") opts.json = true;
    else if (arg === "--help" || arg === "-h") opts.help = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (!opts.help && !opts.base) {
    throw new Error("--base <ref> is required");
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
    const result = checkDiffGuards(opts);
    const out = opts.json
      ? `${JSON.stringify(result, null, 2)}\n`
      : formatDiffGuardsReport(result);
    (opts.json || result.ok ? io.stdout : io.stderr).write(out);
    return result.ok ? 0 : 1;
  } catch (err) {
    io.stderr.write(`diff-guards: ${errMsg(err)}\n`);
    return stage === "parse" ? 2 : 1;
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  process.exitCode = runCli();
}
