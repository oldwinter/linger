import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";

export const HARD_SKIP_DIRS = new Set(
  "evolution,.git,node_modules,dist,build,coverage,.worktrees,vendor,generated,.cache,.pnpm-store,.linger-runtime,playwright-report,test-results".split(
    ",",
  ),
);

const SCAN_EXTENSIONS = new Set(
  ".go,.sql,.ts,.tsx,.mts,.cts,.js,.mjs,.cjs,.yml,.yaml".split(","),
);

const GENERATED_SUFFIXES =
  ".gen.go,.gen.ts,.gen.js,.sql.go,.min.js,.d.ts,.d.mts".split(",");

const TEST_PATH_RE =
  /(?:^|\/)(?:__tests__|tests?|testsupport|testutil|testserver|fixtures?)\/|\.(?:test|spec|tear|bench)\.[cm]?[jt]sx?$|_test\.go$|Test\.kt$/;

const IGNORE_RE =
  /(?:\/\/|--|#)\s*perf-scan-ignore:\s*([a-z0-9-]+)\s*\(([^)]+)\)/i;

export function toPosix(relPath) {
  return relPath.split(path.sep).join("/").replace(/^\.\//, "");
}

export function isHardSkippedPath(rawPath) {
  const rel = toPosix(rawPath).replace(/^\/+/, "");
  if (!rel || rel === "skills/builtin" || rel.startsWith("skills/builtin/")) {
    return true;
  }
  if (rel.includes("/skills/builtin/")) return true;
  if (rel.split("/").some((seg) => HARD_SKIP_DIRS.has(seg))) return true;
  return GENERATED_SUFFIXES.some((suffix) => rel.endsWith(suffix));
}

export function isTestPath(relPath) {
  return TEST_PATH_RE.test(toPosix(relPath));
}

export function walkFiles(rootDir, explicitPaths = null) {
  const results = new Set();
  const walkDir = (absDir) => {
    let entries;
    try {
      entries = readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (HARD_SKIP_DIRS.has(entry.name)) continue;
      const absChild = path.join(absDir, entry.name);
      const rel = toPosix(path.relative(rootDir, absChild));
      if (isHardSkippedPath(rel)) continue;
      if (entry.isDirectory()) walkDir(absChild);
      else if (
        entry.isFile() &&
        SCAN_EXTENSIONS.has(path.extname(entry.name))
      ) {
        results.add(rel);
      }
    }
  };
  const visitRoot = (absPath) => {
    const rel = toPosix(path.relative(rootDir, absPath));
    if (rel && (rel.startsWith("..") || isHardSkippedPath(rel))) return;
    let stat;
    try {
      stat = statSync(absPath);
    } catch {
      return;
    }
    if (stat.isDirectory()) walkDir(absPath);
    else if (stat.isFile() && rel && SCAN_EXTENSIONS.has(path.extname(rel))) {
      results.add(rel);
    }
  };
  if (explicitPaths?.length) {
    for (const item of explicitPaths) {
      visitRoot(path.isAbsolute(item) ? item : path.resolve(rootDir, item));
    }
  } else {
    walkDir(rootDir);
  }
  return [...results].sort();
}

export function resolveDiffFiles(rootDir, baseRef, gitExec = null) {
  const runGit =
    gitExec ??
    ((args) =>
      execFileSync("git", args, {
        cwd: rootDir,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        maxBuffer: 32 * 1024 * 1024,
      }));
  const mergeBase = runGit([
    "merge-base",
    `${baseRef}^{commit}`,
    "HEAD",
  ]).trim();
  if (!mergeBase) {
    throw new Error(`Unable to resolve merge-base for ${baseRef}`);
  }
  const diffRaw = runGit([
    "diff",
    "-z",
    "--name-status",
    "--no-renames",
    "--diff-filter=ACMRT",
    mergeBase,
  ]);
  const untrackedRaw = runGit([
    "ls-files",
    "-z",
    "--others",
    "--exclude-standard",
  ]);

  const keep = (rel) =>
    rel !== "" &&
    !isHardSkippedPath(rel) &&
    SCAN_EXTENSIONS.has(path.extname(rel)) &&
    existsSync(path.join(rootDir, rel));

  const changedSet = new Set();
  const added = new Set();
  const tokens = diffRaw.split("\0");
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    const status = tokens[i];
    const rel = toPosix(tokens[i + 1]);
    if (!keep(rel)) continue;
    changedSet.add(rel);
    if (status === "A") added.add(rel);
  }
  for (const raw of untrackedRaw.split("\0")) {
    const rel = toPosix(raw);
    if (!keep(rel)) continue;
    changedSet.add(rel);
    added.add(rel);
  }
  return { mergeBase, changed: [...changedSet].sort(), added };
}

export function stripGoSource(source) {
  const out = [];
  const len = source.length;
  let i = 0;
  let seg = 0;
  const flush = (end) => {
    if (end > seg) out.push(source.slice(seg, end));
  };
  const blank = (from, to) => {
    out.push(source.slice(from, to).replace(/[^\n]/g, " "));
  };
  while (i < len) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === "/" && next === "/") {
      flush(i);
      const nl = source.indexOf("\n", i + 2);
      const end = nl === -1 ? len : nl;
      out.push(" ".repeat(end - i));
      i = seg = end;
      continue;
    }
    if (ch === "/" && next === "*") {
      flush(i);
      const close = source.indexOf("*/", i + 2);
      const end = close === -1 ? len : close + 2;
      blank(i, end);
      i = seg = end;
      continue;
    }
    if (ch === "`" || ch === '"' || ch === "'") {
      flush(i);
      const start = i;
      i += 1;
      while (i < len && source[i] !== ch) {
        i += ch !== "`" && source[i] === "\\" && i + 1 < len ? 2 : 1;
      }
      if (i < len) i += 1;
      blank(start, i);
      seg = i;
      continue;
    }
    i += 1;
  }
  flush(len);
  return out.join("");
}

export function stripLineAndBlockComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (block) => block.replace(/[^\n]/g, " "))
    .replace(
      /(^|[^:\\])\/\/[^\n]*/g,
      (match, prefix) => prefix + " ".repeat(match.length - prefix.length),
    );
}

export function isIgnored(lines, lineNumber, ruleId) {
  for (const text of [
    lines[lineNumber - 1] ?? "",
    lines[lineNumber - 2] ?? "",
  ]) {
    const match = IGNORE_RE.exec(text);
    if (match && match[1].toLowerCase() === ruleId && match[2].trim()) {
      return true;
    }
  }
  return false;
}

export function lineNumberAt(text, offset) {
  let line = 1;
  for (let i = 0; i < offset; i += 1) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

export function makeFinding(rule, file, line, message, suggestion) {
  return {
    ruleId: rule.id,
    domain: rule.domain,
    severity: rule.severity,
    file,
    line,
    message,
    suggestion,
  };
}
