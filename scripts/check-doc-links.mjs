import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
// Published Skill versions are immutable, so their links are not checked or edited here.
const skippedPrefixes = ["skills/builtin/"];

export const REPO_TOP_LEVEL_DIRS = new Set([
  ".agents",
  ".claude",
  ".codex",
  ".github",
  ".husky",
  "apps",
  "assets",
  "contracts",
  "deploy",
  "docs",
  "e2e",
  "evolution",
  "examples",
  "mobile",
  "packages",
  "patches",
  "scripts",
  "services",
  "skills",
  "tests",
  "third_party",
]);

export const ARCH_DOC_OWNER_DIRS = Object.freeze({
  computer: "apps/computer",
  desktop: "apps/desktop",
  "linger-installer": "apps/linger-installer",
  "local-installation": "packages/local-installation",
  "node-services": "apps/node-services",
  "node-services-agent": "apps/node-services",
  teamhub: "apps/teamhub",
  "voice-runtime": "apps/voice-runtime",
});

const BUILD_OUTPUT_SEGMENTS = new Set([
  "dist",
  "build",
  "node_modules",
  ".next",
  "coverage",
  "target",
]);

const linkPattern =
  /!?\[(?:[^[\]]|\[[^\]]*\])*\]\(\s*(<[^>]*>|(?:[^\s()]|\([^\s()]*\))+)(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)/g;
const inlineCodePattern = /(`+)([^`\r\n]+?)\1/g;

function normalizeRelPath(file) {
  return String(file ?? "")
    .replaceAll("\\", "/")
    .replace(/^\.\//, "");
}

/**
 * Returns true when a Markdown file is covered by backtick repository-path
 * drift validation.
 */
export function isBacktickCheckedDoc(file) {
  const normalized = normalizeRelPath(file);
  return (
    normalized === "AGENTS.md" ||
    /^\.claude\/rules\/[^/]+\.md$/.test(normalized) ||
    /^docs\/architecture\/.+\.md$/.test(normalized) ||
    /^docs\/agents-md-refs\/[^/]+\.md$/.test(normalized) ||
    /^\.agents\/skills\/[^/]+\/(?:SKILL\.md|references\/.+\.md)$/.test(
      normalized,
    )
  );
}

function stripFencedCode(markdown) {
  const kept = [];
  let fence = null;
  for (const line of markdown.split("\n")) {
    const match = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fence) {
      if (
        match &&
        match[1][0] === fence.char &&
        match[1].length >= fence.length &&
        line.trim() === match[1]
      ) {
        fence = null;
      }
      continue;
    }
    if (match) {
      fence = { char: match[1][0], length: match[1].length };
      continue;
    }
    kept.push(line);
  }
  return kept.join("\n");
}

function stripInlineCode(markdown) {
  return markdown.replace(/(`+)[\s\S]*?\1/g, "");
}

function headingSlug(value) {
  return value
    .replace(/<[^>]+>/g, "")
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, "")
    .replace(/\s/g, "-");
}

/** GitHub-style anchors of every ATX heading in one Markdown document. */
export function headingAnchors(markdown) {
  const anchors = new Set();
  const nextSuffix = new Map();
  for (const match of stripFencedCode(markdown).matchAll(
    /^#{1,6}\s+(.+?)\s*#*\s*$/gm,
  )) {
    const slug = headingSlug(match[1]);
    let anchor = slug;
    let suffix = nextSuffix.get(slug) ?? 1;
    while (anchors.has(anchor)) anchor = `${slug}-${suffix++}`;
    nextSuffix.set(slug, suffix);
    anchors.add(anchor);
  }
  return anchors;
}

function hasAnchor(headings, fragment) {
  try {
    return headings.has(decodeURIComponent(fragment).toLowerCase());
  } catch {
    return false;
  }
}

function readAnchors(file) {
  try {
    return headingAnchors(readFileSync(file, "utf8"));
  } catch {
    return new Set();
  }
}

/**
 * Returns the local link targets of one Markdown document that do not resolve,
 * including missing headings in this document or another Markdown file.
 * `exists` and `anchors` receive an absolute path.
 */
export function findBrokenLinks(
  markdown,
  file,
  { root = repositoryRoot, exists = existsSync, anchors = readAnchors } = {},
) {
  const text = stripInlineCode(stripFencedCode(markdown));
  const broken = [];
  let localAnchors;
  for (const match of text.matchAll(linkPattern)) {
    const target = match[1];
    if (
      /^[a-z][a-z0-9+.-]*:/i.test(target) ||
      target.startsWith("<") ||
      /[<{$]/.test(target)
    ) {
      continue;
    }
    if (target.startsWith("#")) {
      const fragment = target.slice(1);
      if (!fragment) continue;
      localAnchors ??= headingAnchors(markdown);
      if (!hasAnchor(localAnchors, fragment)) broken.push(target);
      continue;
    }
    const withoutSuffix = target.replace(/[#?].*$/s, "");
    if (withoutSuffix === "") continue;
    let decoded;
    try {
      decoded = decodeURIComponent(withoutSuffix);
    } catch {
      broken.push(target);
      continue;
    }
    const resolved = decoded.startsWith("/")
      ? path.join(root, decoded)
      : path.resolve(root, path.dirname(file), decoded);
    if (!exists(resolved)) {
      broken.push(target);
      continue;
    }
    const fragment = /#([^?]*)/.exec(target)?.[1];
    if (!fragment || !resolved.toLowerCase().endsWith(".md")) continue;
    if (!hasAnchor(anchors(resolved), fragment)) broken.push(target);
  }
  return broken;
}

function stripSurroundingPunctuation(token) {
  let value = token.replace(/^['"]+|['",;:)]+$/g, "");
  // Strip a single sentence-ending period without eating `..` or `...`.
  if (value.endsWith(".") && !value.endsWith("..")) {
    value = value.slice(0, -1);
  }
  if (value.startsWith("(") && !value.includes(")")) {
    value = value.slice(1);
  }
  return value;
}

function extractBacktickPathCandidate(token, topLevelDirs, hasCdBase) {
  const cleanedToken = stripSurroundingPunctuation(token);
  if (!cleanedToken.includes("/")) return null;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(cleanedToken)) return null;
  if (/^mailto:/i.test(cleanedToken)) return null;
  if (/^[/\-~$@:]/.test(cleanedToken)) return null;
  if (
    /[<>{}*?$[\]()|=]/.test(cleanedToken) ||
    cleanedToken.includes("...") ||
    cleanedToken.includes("..") ||
    cleanedToken.includes("\u2026")
  ) {
    return null;
  }
  const hadDotSlash = cleanedToken.startsWith("./");
  const normalized = cleanedToken
    .replace(/^\.\//, "")
    .replace(/[#?].*$/, "")
    .replace(/:\d+(?:-\d+|:\d+)?$/, "")
    .replace(/\/+$/, "");
  if (!normalized || !normalized.includes("/")) return null;
  const parts = normalized.split("/");
  if (parts.some((part) => part === "" || BUILD_OUTPUT_SEGMENTS.has(part))) {
    return null;
  }
  if (!topLevelDirs.has(parts[0]) && !(hasCdBase && hadDotSlash)) return null;
  return { normalized, hadDotSlash, parts };
}

function resolveBacktickCandidate(
  candidate,
  normalizedFile,
  { root, exists, cdDir, topLevelDirs },
) {
  if (cdDir && candidate.hadDotSlash) {
    if (exists(path.resolve(root, cdDir, candidate.normalized))) return true;
    if (
      topLevelDirs.has(candidate.parts[0]) &&
      exists(path.resolve(root, candidate.normalized))
    ) {
      return true;
    }
    return false;
  }
  if (exists(path.resolve(root, candidate.normalized))) return true;
  if (cdDir && exists(path.resolve(root, cdDir, candidate.normalized))) {
    return true;
  }
  const docDir = path.posix.dirname(normalizedFile);
  if (
    docDir &&
    docDir !== "." &&
    exists(path.resolve(root, docDir, candidate.normalized))
  ) {
    return true;
  }
  const archMatch = /^docs\/architecture\/([^/]+)\//.exec(normalizedFile);
  const owner = archMatch ? ARCH_DOC_OWNER_DIRS[archMatch[1]] : undefined;
  if (owner) {
    if (exists(path.resolve(root, owner, candidate.normalized))) return true;
    const withoutSymbol = candidate.normalized.replace(
      /\.[A-Z][A-Za-z0-9_]*$/,
      "",
    );
    if (
      withoutSymbol !== candidate.normalized &&
      exists(path.resolve(root, owner, withoutSymbol))
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Returns inline-backtick repository paths in one Markdown document that do
 * not resolve to an existing path. Only slash-delimited paths rooted at a known
 * top-level repository directory (or `./...` after `cd <dir>`) are checked;
 * URLs, globs, template placeholders, and ephemeral build outputs are ignored.
 */
export function findBrokenBacktickPaths(
  markdown,
  file,
  {
    root = repositoryRoot,
    exists = existsSync,
    topLevelDirs = REPO_TOP_LEVEL_DIRS,
  } = {},
) {
  const normalizedFile = normalizeRelPath(file);
  const text = stripFencedCode(markdown);
  const broken = [];
  for (const match of text.matchAll(inlineCodePattern)) {
    const tokens = match[2].trim().split(/\s+/).filter(Boolean);
    let cdDir = null;
    for (let index = 0; index < tokens.length; index += 1) {
      const token = tokens[index];
      if (token === "cd" && index + 1 < tokens.length) {
        const next = stripSurroundingPunctuation(tokens[index + 1]).replace(
          /^\.\//,
          "",
        );
        if (next && !/[<>{}*?$[\]()|]/.test(next)) {
          cdDir = next.replace(/\/+$/, "");
        }
        continue;
      }
      const candidate = extractBacktickPathCandidate(
        token,
        topLevelDirs,
        Boolean(cdDir),
      );
      if (!candidate) continue;
      if (
        !resolveBacktickCandidate(candidate, normalizedFile, {
          root,
          exists,
          cdDir,
          topLevelDirs,
        })
      ) {
        broken.push(candidate.normalized);
      }
    }
  }
  return broken;
}

function main() {
  const files = execFileSync("git", ["ls-files", "-z", "*.md"], {
    cwd: repositoryRoot,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  })
    .split("\0")
    .filter(
      (file) =>
        file !== "" &&
        !skippedPrefixes.some((prefix) => file.startsWith(prefix)) &&
        existsSync(path.join(repositoryRoot, file)),
    );
  let linkFailures = 0;
  let backtickFailures = 0;
  let backtickCheckedFiles = 0;
  for (const file of files) {
    const markdown = readFileSync(path.join(repositoryRoot, file), "utf8");
    for (const target of findBrokenLinks(markdown, file)) {
      console.log(`${file}: ${target}`);
      linkFailures += 1;
    }
    if (isBacktickCheckedDoc(file)) {
      backtickCheckedFiles += 1;
      for (const target of findBrokenBacktickPaths(markdown, file)) {
        console.log(`${file}: \`${target}\` (missing backtick repo path)`);
        backtickFailures += 1;
      }
    }
  }
  if (linkFailures > 0 || backtickFailures > 0) {
    const parts = [];
    if (linkFailures > 0) parts.push(`${linkFailures} broken Markdown link(s)`);
    if (backtickFailures > 0) {
      parts.push(`${backtickFailures} broken backtick repo path(s)`);
    }
    console.error(parts.join(", "));
    process.exit(1);
  }
  console.log(
    `Checked Markdown links in ${files.length} files and backtick repo paths in ${backtickCheckedFiles} files: all resolve`,
  );
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) main();
