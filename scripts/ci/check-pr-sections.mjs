#!/usr/bin/env node
// Validates concise 6-section pull request descriptions to curb review fatigue.
// Uses only Node.js built-in modules so it runs directly on ubuntu-slim without
// `pnpm install`.
import { appendFileSync, readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const REQUIRED_SECTIONS = [
  "ELI5",
  "Problem",
  "What Changed",
  "Visual Proof",
  "Performance",
  "Risk",
];

export const DEFAULT_MAX_VISIBLE_CHARS = 6_000;

const CANONICAL_SECTION_MAP = new Map(
  REQUIRED_SECTIONS.map((name) => [normalizeHeadingKey(name), name]),
);

const BARE_PLACEHOLDER_PATTERNS = [
  /^n\/?a$/i,
  /^not\s+applicable$/i,
  /^none$/i,
  /^nothing$/i,
  /^nil$/i,
  /^null$/i,
  /^no$/i,
  /^nope$/i,
  /^todo$/i,
  /^tbd$/i,
  /^tba$/i,
  /^wip$/i,
  /^fixme$/i,
  /^pending$/i,
  /^coming\s+soon$/i,
  /^fill\s*(?:me\s*)?in$/i,
  /^placeholder$/i,
  /^[-–—.*•·?/+]+$/,
];

const UNCOMPLETED_BECAUSE_PATTERN =
  /^(?:none|n\/?a|not\s+applicable|no\s+(?:impact|change|changes|perf(?:ormance)?\s+impact))(?:\s*[,;:\-–—])?\s+because\b(.*)$/i;

const NON_VISUAL_DISMISSAL_PATTERN =
  /^(?:n\/?a|not\s+applicable|none|no\s+(?:ui|visual)(?:\s+(?:change|changes|impact|proof))?)\b([\s\S]*)$/i;

const VISUAL_EVIDENCE_PATTERN =
  /!\[[^\]]*]\(\s*[^)\s]+\s*\)|<(?:img|video|source)\b[^>]*\bsrc\s*=|https?:\/\/[^\s)>]+/i;

export const UI_PATH_PATTERNS = [
  /^apps\/web\/src\//,
  /^apps\/web\/[^/]+\.html$/,
  /^apps\/desktop\/src\/shell\//,
  /^apps\/homepage\/public\//,
  /^apps\/chrome-extension\/(?:src\/ui\/|src\/tab-overlay\.ts$|static\/)/,
  /^apps\/web-installer\/internal\/ui\//,
];

const TEST_OR_FIXTURE_PATH_PATTERN =
  /(?:^|\/)(?:__tests__|__mocks__|testdata|test-fixtures|tests?|e2e)\/|(?:(?:\.(?:test|spec)|[.-]test[.-]helpers?)\.[^/]+|_test\.go)$/i;

export const PERF_SENSITIVE_PATH_PATTERNS = [
  /^apps\/node-services\/src\/(?:agent|hybrid-router)\//,
  /^apps\/computer\/local-daemon\/internal\/(?:provider|daemon|runcommunication)\//,
  /^apps\/teamhub\/migrations\//,
  /^apps\/teamhub\/internal\/(?:app|store|messagecreation|roomcreation|roomagent|roomevent|roomdocument|realtime|mobilegateway|enterprise|reminder|agentmessages|agentsendmessage|runcommunication)\//,
];

// CommonMark fenced code blocks: backtick fence info strings may not contain
// backticks, while tilde fences allow any info string.
const FENCE_OPEN_PATTERN = /^ {0,3}(?:(`{3,})[^`]*$|(~{3,}))/;
const FENCE_CLOSE_PATTERN = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;

function matchFenceOpen(line) {
  const match = FENCE_OPEN_PATTERN.exec(line);
  if (!match) return null;
  const marker = match[1] ?? match[2];
  return { char: marker[0], length: marker.length };
}

function isFenceClose(line, fence) {
  const match = FENCE_CLOSE_PATTERN.exec(line);
  return Boolean(
    match && match[1][0] === fence.char && match[1].length >= fence.length,
  );
}

function findExactClosingBackticks(text, startPos, runLen) {
  let pos = startPos;
  while (pos < text.length) {
    const nextTick = text.indexOf("`", pos);
    if (nextTick === -1) return -1;
    let nextEnd = nextTick;
    while (nextEnd < text.length && text[nextEnd] === "`") {
      nextEnd += 1;
    }
    if (nextEnd - nextTick === runLen) {
      return nextEnd;
    }
    pos = nextEnd;
  }
  return -1;
}

function maskInlineCodeSpans(line, makeToken) {
  let out = "";
  let cursor = 0;
  while (cursor < line.length) {
    const tickIdx = line.indexOf("`", cursor);
    if (tickIdx === -1) {
      out += line.slice(cursor);
      break;
    }
    let runEnd = tickIdx;
    while (runEnd < line.length && line[runEnd] === "`") {
      runEnd += 1;
    }
    const runLen = runEnd - tickIdx;
    const closeEnd = findExactClosingBackticks(line, runEnd, runLen);
    if (closeEnd !== -1) {
      out += line.slice(cursor, tickIdx);
      out += makeToken(line.slice(tickIdx, closeEnd));
      cursor = closeEnd;
    } else {
      out += line.slice(cursor, runEnd);
      cursor = runEnd;
    }
  }
  return out;
}

function normalizeHeadingKey(raw) {
  return String(raw ?? "")
    .replace(/<[^>]+>/g, "")
    .replace(/[*_`~]/g, "")
    .replace(/[:\s]+$/g, "")
    .trim()
    .replace(/\s+/g, " ")
    .toLowerCase();
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Strips HTML comments outside fenced code blocks and inline backtick code
 * spans while preserving line count and keeping code intact.
 */
export function stripHtmlComments(markdown) {
  const input = String(markdown ?? "").replace(/\r\n?/g, "\n");
  const lines = input.split("\n");
  const outputLines = [];
  let fence = null;
  let inComment = false;

  for (const line of lines) {
    if (fence) {
      if (isFenceClose(line, fence)) {
        fence = null;
      }
      outputLines.push(line);
      continue;
    }

    if (!inComment) {
      const opened = matchFenceOpen(line);
      if (opened) {
        fence = opened;
        outputLines.push(line);
        continue;
      }
    }

    let result = "";
    let cursor = 0;
    while (cursor < line.length) {
      if (inComment) {
        const endIdx = line.indexOf("-->", cursor);
        if (endIdx === -1) {
          cursor = line.length;
        } else {
          inComment = false;
          cursor = endIdx + 3;
        }
      } else {
        const tickIdx = line.indexOf("`", cursor);
        const startIdx = line.indexOf("<!--", cursor);

        if (tickIdx === -1 && startIdx === -1) {
          result += line.slice(cursor);
          cursor = line.length;
        } else if (startIdx !== -1 && (tickIdx === -1 || startIdx < tickIdx)) {
          result += line.slice(cursor, startIdx);
          inComment = true;
          cursor = startIdx + 4;
        } else {
          let runEnd = tickIdx;
          while (runEnd < line.length && line[runEnd] === "`") {
            runEnd += 1;
          }
          const runLen = runEnd - tickIdx;
          const closeEnd = findExactClosingBackticks(line, runEnd, runLen);
          if (closeEnd !== -1) {
            result += line.slice(cursor, closeEnd);
            cursor = closeEnd;
          } else {
            result += line.slice(cursor, runEnd);
            cursor = runEnd;
          }
        }
      }
    }
    outputLines.push(result);
  }

  return outputLines.join("\n");
}

function maskMarkdownCode(markdown) {
  const raw = String(markdown ?? "");
  let tokenPrefix = "__PR_CODE_TOKEN_";
  while (raw.includes(tokenPrefix)) {
    tokenPrefix += "X";
  }
  const placeholders = [];
  const makeToken = (value) => {
    const idx = placeholders.length;
    placeholders.push(value);
    return `${tokenPrefix}${idx}__`;
  };
  const lines = raw.split("\n");
  const outLines = [];
  let fence = null;
  let fenceLines = [];

  for (const line of lines) {
    if (fence) {
      fenceLines.push(line);
      if (isFenceClose(line, fence)) {
        outLines.push(makeToken(fenceLines.join("\n")));
        fence = null;
        fenceLines = [];
      }
      continue;
    }

    const opened = matchFenceOpen(line);
    if (opened) {
      fence = opened;
      fenceLines = [line];
      continue;
    }

    outLines.push(maskInlineCodeSpans(line, makeToken));
  }

  if (fenceLines.length > 0) {
    outLines.push(makeToken(fenceLines.join("\n")));
  }

  return { masked: outLines.join("\n"), placeholders, tokenPrefix };
}

function restoreMarkdownCode(text, placeholders, tokenPrefix) {
  const pattern = new RegExp(`${tokenPrefix}(\\d+)__`, "g");
  return text.replace(pattern, (_, idx) => {
    return placeholders[Number(idx)] ?? "";
  });
}

function inspectDetailsUsage(markdown) {
  const { masked, placeholders, tokenPrefix } = maskMarkdownCode(markdown);
  const detailsPattern = /<details\b[^>]*>[\s\S]*?<\/details>/gi;
  const hasDetails = detailsPattern.test(masked);
  const withoutDetails = restoreMarkdownCode(
    masked.replace(detailsPattern, ""),
    placeholders,
    tokenPrefix,
  );
  return { hasDetails, outsideDetailsLength: withoutDetails.trim().length };
}

function stripFenceDelimiters(text) {
  const kept = [];
  let fence = null;
  for (const line of String(text ?? "").split("\n")) {
    if (fence) {
      if (isFenceClose(line, fence)) {
        fence = null;
      } else {
        kept.push(line);
      }
      continue;
    }
    const opened = matchFenceOpen(line);
    if (opened) {
      fence = opened;
      continue;
    }
    kept.push(line);
  }
  return kept.join("\n");
}

/**
 * Parses level-2 and level-3 headings after stripping HTML comments and
 * ignoring headings inside Markdown fenced code blocks.
 *
 * Nested subheadings (e.g. `### Backend` inside `## What Changed`) stay part
 * of their parent contract section unless the subheading itself names one of
 * the required sections.
 */
export function parsePrSections(markdown) {
  const withoutComments = stripHtmlComments(markdown);
  const lines = withoutComments.split("\n");
  const sections = new Map();
  let fence = null;
  let current = null;

  for (const line of lines) {
    if (fence) {
      if (isFenceClose(line, fence)) {
        fence = null;
      }
      if (current) current.lines.push(line);
      continue;
    }

    const opened = matchFenceOpen(line);
    if (opened) {
      fence = opened;
      if (current) current.lines.push(line);
      continue;
    }

    const headingMatch = /^ {0,3}(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const rawTitle = headingMatch[2];
      const canonical =
        level === 2 || level === 3
          ? CANONICAL_SECTION_MAP.get(normalizeHeadingKey(rawTitle))
          : undefined;

      if (canonical) {
        let entry = sections.get(canonical);
        if (!entry) {
          entry = {
            name: canonical,
            level,
            occurrences: 0,
            lines: [],
          };
          sections.set(canonical, entry);
        }
        entry.occurrences += 1;
        entry.level = level;
        current = entry;
        continue;
      }

      if (current && level <= current.level) {
        current = null;
        continue;
      }
    }

    if (current) {
      current.lines.push(line);
    }
  }

  const result = {};
  for (const [name, entry] of sections.entries()) {
    result[name] = {
      name,
      level: entry.level,
      occurrences: entry.occurrences,
      body: entry.lines.join("\n").trim(),
    };
  }
  return result;
}

function normalizeSectionProbe(body) {
  const withoutFences = stripFenceDelimiters(body);
  const meaningfulLines = withoutFences
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) =>
      line
        .replace(/^>\s*/, "")
        .replace(/^[-*+]\s+\[[ xX]\]\s*/, "")
        .replace(/^[-*+]\s+/, "")
        .trim(),
    )
    .filter((line) => line.length > 0);

  if (meaningfulLines.length === 0) {
    return "";
  }

  return meaningfulLines
    .join(" ")
    .replace(/^[*_`~"'()[\]]+|[*_`~"'()[\]]+$/g, "")
    .trim();
}

function isPlaceholderRemainder(text) {
  const cleaned = String(text ?? "")
    .replace(/^[\s,:;\-–—.!?()[\]<>]+/, "")
    .replace(/[\s,:;\-–—.!?()[\]<>]+$/, "")
    .trim();
  if (!cleaned) return true;
  if (BARE_PLACEHOLDER_PATTERNS.some((pattern) => pattern.test(cleaned))) {
    return true;
  }
  if (
    /^(?:explain|reason|details|why|fill\s+in|your\s+reason)$/i.test(cleaned)
  ) {
    return true;
  }
  return false;
}

function classifyPlaceholder(body) {
  const probe = normalizeSectionProbe(body);
  if (!probe) {
    return { invalid: true, reason: "section is empty" };
  }

  const strippedPunct = probe.replace(/[.!:;]+$/g, "").trim();
  if (
    !strippedPunct ||
    BARE_PLACEHOLDER_PATTERNS.some((pattern) => pattern.test(strippedPunct))
  ) {
    return {
      invalid: true,
      reason: `section contains bare placeholder "${probe}" instead of concrete details`,
    };
  }

  const becauseMatch = UNCOMPLETED_BECAUSE_PATTERN.exec(probe);
  if (becauseMatch) {
    if (isPlaceholderRemainder(becauseMatch[1])) {
      return {
        invalid: true,
        reason:
          'section leaves an uncompleted "None, because" placeholder without a real justification',
      };
    }
  }

  return { invalid: false, probe };
}

function normalizeFilePath(filePath) {
  return String(filePath ?? "")
    .trim()
    .replaceAll("\\", "/")
    .replace(/^\.\//, "");
}

export function isUiFile(filePath) {
  const normalized = normalizeFilePath(filePath);
  if (!normalized || TEST_OR_FIXTURE_PATH_PATTERN.test(normalized)) {
    return false;
  }
  return UI_PATH_PATTERNS.some((pattern) => pattern.test(normalized));
}

export function isPerformanceSensitiveFile(filePath) {
  const normalized = normalizeFilePath(filePath);
  if (!normalized || TEST_OR_FIXTURE_PATH_PATTERN.test(normalized)) {
    return false;
  }
  return PERF_SENSITIVE_PATH_PATTERNS.some((pattern) =>
    pattern.test(normalized),
  );
}

function extractSubstantiveLength(text) {
  return String(text ?? "")
    .replace(/^[\s,:;\-–—]+/, "")
    .replace(/^(?:because|since|as|for)\b/i, "")
    .replace(/\s+/g, " ")
    .trim().length;
}

export function validatePrBody(body, options = {}) {
  const { changedFiles = [], maxVisibleChars = DEFAULT_MAX_VISIBLE_CHARS } =
    options;

  const normalizedFiles = [...new Set(changedFiles.map(normalizeFilePath))]
    .filter(Boolean)
    .sort();
  const uiFiles = normalizedFiles.filter(isUiFile);
  const perfFiles = normalizedFiles.filter(isPerformanceSensitiveFile);

  const rawBody = String(body ?? "");
  const withoutComments = stripHtmlComments(rawBody);
  const visibleLength = withoutComments.trim().length;
  const { hasDetails, outsideDetailsLength } =
    inspectDetailsUsage(withoutComments);

  const parsed = parsePrSections(rawBody);
  const errors = [];
  const warnings = [];
  const sectionStatuses = {};

  for (const name of REQUIRED_SECTIONS) {
    const section = parsed[name];
    if (!section) {
      sectionStatuses[name] = {
        status: "missing",
        detail: `Missing required section "## ${name}"`,
      };
      errors.push(`Missing required section "## ${name}".`);
      continue;
    }

    const check = classifyPlaceholder(section.body);
    if (check.invalid) {
      sectionStatuses[name] = {
        status: "invalid",
        detail: check.reason,
      };
      errors.push(`Section "## ${name}" is invalid: ${check.reason}.`);
      continue;
    }

    sectionStatuses[name] = {
      status: "ok",
      detail: "Present",
    };
  }

  // UI / renderer changed-files awareness for Visual Proof.
  if (uiFiles.length > 0 && sectionStatuses["Visual Proof"]?.status === "ok") {
    const visualBody = parsed["Visual Proof"].body;
    const hasVisualEvidence = VISUAL_EVIDENCE_PATTERN.test(visualBody);
    const sample = uiFiles.slice(0, 3).join(", ");
    const suffix = uiFiles.length > 3 ? ` (+${uiFiles.length - 3} more)` : "";

    if (!hasVisualEvidence) {
      const probe = normalizeSectionProbe(visualBody);
      const dismissalMatch = NON_VISUAL_DISMISSAL_PATTERN.exec(probe);
      if (dismissalMatch) {
        const justification = dismissalMatch[1] ?? "";
        if (
          isPlaceholderRemainder(justification) ||
          extractSubstantiveLength(justification) < 20
        ) {
          sectionStatuses["Visual Proof"] = {
            status: "invalid",
            detail:
              "UI/renderer paths changed; N/A requires a specific non-visual justification or screenshot/link",
          };
          errors.push(
            `Section "## Visual Proof" dismisses visual proof without a specific non-visual rationale while UI/renderer files changed (${sample}${suffix}). Attach a screenshot/recording link or explain concretely why no rendered output changed.`,
          );
        } else {
          warnings.push(
            `UI/renderer files changed (${sample}${suffix}). "## Visual Proof" gave a non-visual rationale; attach a before/after screenshot or link if any rendered output could be affected.`,
          );
        }
      } else {
        warnings.push(
          `UI/renderer files changed (${sample}${suffix}), and "## Visual Proof" has no image, video, or link. Consider attaching a screenshot, recording, or orphan-branch evidence link.`,
        );
      }
    }
  }

  // Critical-path awareness for Performance.
  if (perfFiles.length > 0 && sectionStatuses.Performance?.status === "ok") {
    const perfBody = parsed.Performance.body;
    const probe = normalizeSectionProbe(perfBody);
    const becauseMatch = UNCOMPLETED_BECAUSE_PATTERN.exec(probe);
    const sample = perfFiles.slice(0, 3).join(", ");
    const suffix =
      perfFiles.length > 3 ? ` (+${perfFiles.length - 3} more)` : "";

    if (becauseMatch) {
      const reasonLength = extractSubstantiveLength(becauseMatch[1]);
      if (reasonLength < 20) {
        sectionStatuses.Performance = {
          status: "invalid",
          detail:
            "Critical/hot-path files changed; provide a concrete performance justification",
        };
        errors.push(
          `Section "## Performance" has an overly brief "None, because ..." rationale while performance-sensitive files changed (${sample}${suffix}). Explicitly address round trips, DB queries, or file walks.`,
        );
      } else {
        warnings.push(
          `Performance-sensitive files changed (${sample}${suffix}). Double-check that no extra network round trips, DB queries, or file walks were added on the critical path.`,
        );
      }
    }
  }

  // Conciseness / readability reminder (advisory only, never an error).
  if (visibleLength > maxVisibleChars && !hasDetails) {
    warnings.push(
      `PR description has ${visibleLength} visible characters (recommended <= ${maxVisibleChars}) without a <details> block. Collapse verbose logs, traces, or test matrices inside <details> to reduce review fatigue.`,
    );
  } else if (hasDetails && outsideDetailsLength > maxVisibleChars) {
    warnings.push(
      `PR description still has ${outsideDetailsLength} visible characters outside <details> (recommended <= ${maxVisibleChars}). Trim the top-level summary so reviewers can scan it quickly.`,
    );
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    sections: sectionStatuses,
    stats: {
      visibleLength,
      outsideDetailsLength,
      hasDetails,
      changedFileCount: normalizedFiles.length,
      uiFiles,
      perfFiles,
    },
  };
}

export function formatMarkdownReport(result, options = {}) {
  const { mode = "advisory", prNumber = null } = options;
  const heading = prNumber
    ? `## PR Contract Check (PR #${prNumber})`
    : "## PR Contract Check";
  const statusLabel = result.ok
    ? "PASS"
    : mode === "blocking"
      ? "FAIL (blocking)"
      : "ADVISORY (non-blocking)";

  const lines = [
    heading,
    "",
    `- **Status**: ${statusLabel}`,
    `- **Mode**: \`${mode}\`${mode === "advisory" ? " (set repository variable `PR_CONTRACT_ENFORCE=true` to enforce as blocking)" : ""}`,
    `- **Visible length**: ${result.stats.visibleLength} chars${result.stats.hasDetails ? ` (${result.stats.outsideDetailsLength} outside \`<details>\`)` : ""}`,
    `- **Changed files inspected**: ${result.stats.changedFileCount} (UI/renderer: ${result.stats.uiFiles.length}, perf-sensitive: ${result.stats.perfFiles.length})`,
    "",
    "| Section | Status | Notes |",
    "| --- | --- | --- |",
  ];

  for (const name of REQUIRED_SECTIONS) {
    const entry = result.sections[name] ?? {
      status: "missing",
      detail: "Missing",
    };
    const icon = entry.status === "ok" ? "Pass" : entry.status.toUpperCase();
    lines.push(
      `| \`## ${name}\` | ${icon} | ${entry.detail.replaceAll("|", "\\|")} |`,
    );
  }

  if (result.errors.length > 0) {
    lines.push("", "### Findings to Fix", "");
    for (const err of result.errors) {
      lines.push(`- ${err}`);
    }
    lines.push(
      "",
      "### How to Fix",
      "",
      "Update the PR description using the 6-section template in `.github/pull_request_template.md`: `## ELI5`, `## Problem`, `## What Changed`, `## Visual Proof`, `## Performance`, and `## Risk`. Avoid bare `N/A`, `None`, `TODO`, `TBD`, `-`, or an uncompleted `None, because` line.",
    );
  }

  if (result.warnings.length > 0) {
    lines.push("", "### Readability & Evidence Suggestions", "");
    for (const warning of result.warnings) {
      lines.push(`- ${warning}`);
    }
  }

  lines.push("");
  return lines.join("\n");
}

/**
 * Fetches all changed file paths for a pull request using GitHub REST API
 * pagination with Node's built-in fetch (no external CLI dependencies).
 */
export async function fetchPrChangedFiles({
  apiUrl = "https://api.github.com",
  repo,
  prNumber,
  token,
  fetchImpl = globalThis.fetch,
  maxPages = 30,
  perPage = 100,
  maxAttempts = 2,
  retryDelayMs = 500,
  sleep = defaultSleep,
  timeoutMs = 10_000,
}) {
  if (!repo || !prNumber) {
    throw new Error("Both repo and prNumber are required to fetch PR files");
  }
  const files = [];
  const headers = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  const base = apiUrl.replace(/\/$/, "");
  for (let page = 1; page <= maxPages; page += 1) {
    const url = `${base}/repos/${repo}/pulls/${prNumber}/files?per_page=${perPage}&page=${page}`;
    let response;
    for (let attempt = 1; attempt <= Math.max(1, maxAttempts); attempt += 1) {
      try {
        response = await fetchImpl(url, {
          headers,
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (error) {
        if (attempt < maxAttempts) {
          await sleep(retryDelayMs * attempt);
          continue;
        }
        throw new Error(
          `Failed to fetch PR #${prNumber} files (page ${page}): ${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        );
      }

      if (
        (response.status >= 500 || response.status === 429) &&
        attempt < maxAttempts
      ) {
        await sleep(retryDelayMs * attempt);
        continue;
      }
      break;
    }

    if (!response || !response.ok) {
      throw new Error(
        `GitHub API returned HTTP ${response?.status ?? "unknown"} fetching PR #${prNumber} files`,
      );
    }

    const batch = await response.json();
    if (!Array.isArray(batch)) {
      throw new Error("GitHub PR files response was not an array");
    }

    for (const item of batch) {
      if (item && typeof item.filename === "string" && item.filename.trim()) {
        files.push(item.filename.trim());
      }
    }

    if (batch.length < perPage) {
      break;
    }
  }

  return [...new Set(files.map(normalizeFilePath))].filter(Boolean).sort();
}

export function parseCliArgs(argv) {
  const opts = {
    body: null,
    bodyFile: null,
    eventPath: null,
    files: [],
    filesFile: null,
    fetchPrFiles: false,
    mode: "blocking",
    maxChars: DEFAULT_MAX_VISIBLE_CHARS,
    summaryFile: null,
    githubAnnotations: false,
    json: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) {
        throw new Error(`Missing value for ${arg}`);
      }
      i += 1;
      return argv[i];
    };

    switch (arg) {
      case "--body":
        opts.body = next();
        break;
      case "--body-file":
        opts.bodyFile = next();
        break;
      case "--event-path":
        opts.eventPath = next();
        break;
      case "--files":
        opts.files.push(
          ...next()
            .split(",")
            .map((v) => v.trim())
            .filter(Boolean),
        );
        break;
      case "--files-file":
        opts.filesFile = next();
        break;
      case "--fetch-pr-files":
        opts.fetchPrFiles = true;
        break;
      case "--mode": {
        const value = next();
        if (value !== "advisory" && value !== "blocking") {
          throw new Error(
            `--mode must be "advisory" or "blocking" (got "${value}")`,
          );
        }
        opts.mode = value;
        break;
      }
      case "--max-chars": {
        const value = Number(next());
        if (!Number.isInteger(value) || value < 100) {
          throw new Error(`--max-chars must be an integer >= 100`);
        }
        opts.maxChars = value;
        break;
      }
      case "--summary-file":
        opts.summaryFile = next();
        break;
      case "--github-annotations":
        opts.githubAnnotations = true;
        break;
      case "--json":
        opts.json = true;
        break;
      case "-h":
      case "--help":
        opts.help = true;
        break;
      default:
        throw new Error(`Unknown option: ${arg}`);
    }
  }

  return opts;
}

function readFilesList(filePath) {
  const raw = readFileSync(filePath, "utf8").trim();
  if (!raw) return [];
  if (raw.startsWith("[")) {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      throw new Error(`Expected JSON array in ${filePath}`);
    }
    return parsed
      .map((item) => (typeof item === "string" ? item : item?.filename))
      .filter((v) => typeof v === "string" && v.trim().length > 0);
  }
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function printUsage() {
  process.stdout.write(
    [
      "Usage: node scripts/ci/check-pr-sections.mjs [options]",
      "",
      "Options:",
      "  --body <markdown>        PR body string to validate",
      "  --body-file <path>       Read PR body markdown from file",
      "  --event-path <path>      Read pull_request.body from GitHub event JSON",
      "  --files <a,b,...>        Comma-separated changed file paths",
      "  --files-file <path>      Newline-delimited or JSON array of changed files",
      "  --fetch-pr-files         Fetch changed files from GitHub REST API",
      "  --mode <advisory|blocking>  Exit 0 in advisory mode, 1 on errors in blocking mode (default: blocking)",
      `  --max-chars <n>          Readability warning threshold (default: ${DEFAULT_MAX_VISIBLE_CHARS})`,
      "  --summary-file <path>    Append Markdown diagnostic summary (e.g. $GITHUB_STEP_SUMMARY)",
      "  --github-annotations     Emit ::error:: / ::warning:: workflow commands",
      "  --json                   Print structured JSON result to stdout",
      "  -h, --help               Show this help message",
      "",
    ].join("\n"),
  );
}

function escapeAnnotation(message) {
  return String(message)
    .replaceAll("%", "%25")
    .replaceAll("\r", "%0D")
    .replaceAll("\n", "%0A");
}

async function main() {
  let opts;
  try {
    opts = parseCliArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(
      `check-pr-sections: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exit(2);
  }

  if (opts.help) {
    printUsage();
    return;
  }

  let body = opts.body;
  let prNumber = process.env.PR_NUMBER ? Number(process.env.PR_NUMBER) : null;
  let repo = process.env.GITHUB_REPOSITORY ?? "";

  if (opts.eventPath) {
    const event = JSON.parse(readFileSync(opts.eventPath, "utf8"));
    const pr = event?.pull_request ?? {};
    if (body === null) {
      body = typeof pr.body === "string" ? pr.body : "";
    }
    if (!prNumber && Number.isInteger(pr.number)) {
      prNumber = pr.number;
    }
    if (!repo && typeof event?.repository?.full_name === "string") {
      repo = event.repository.full_name;
    }
  } else if (opts.bodyFile) {
    body = readFileSync(opts.bodyFile, "utf8");
  } else if (body === null) {
    body = readFileSync(0, "utf8");
  }

  const changedFiles = [...opts.files];
  if (opts.filesFile) {
    changedFiles.push(...readFilesList(opts.filesFile));
  }

  const fetchWarnings = [];
  if (opts.fetchPrFiles && repo && prNumber) {
    try {
      const apiFiles = await fetchPrChangedFiles({
        apiUrl: process.env.GITHUB_API_URL || "https://api.github.com",
        repo,
        prNumber,
        token: process.env.GH_TOKEN || process.env.GITHUB_TOKEN || "",
      });
      changedFiles.push(...apiFiles);
    } catch (error) {
      const message = `Could not fetch PR changed files via GitHub API: ${error instanceof Error ? error.message : String(error)}`;
      if (opts.mode === "blocking") {
        process.stderr.write(`::error::${escapeAnnotation(message)}\n`);
        process.exit(1);
      }
      fetchWarnings.push(message);
    }
  }

  const result = validatePrBody(body, {
    changedFiles,
    maxVisibleChars: opts.maxChars,
  });
  result.warnings.push(...fetchWarnings);

  const markdownReport = formatMarkdownReport(result, {
    mode: opts.mode,
    prNumber,
  });

  if (opts.summaryFile) {
    appendFileSync(opts.summaryFile, markdownReport, "utf8");
  }

  if (opts.githubAnnotations) {
    const errorLevel = opts.mode === "blocking" ? "error" : "warning";
    for (const err of result.errors) {
      process.stdout.write(`::${errorLevel}::${escapeAnnotation(err)}\n`);
    }
    for (const warning of result.warnings) {
      process.stdout.write(`::warning::${escapeAnnotation(warning)}\n`);
    }
  }

  if (opts.json) {
    process.stdout.write(
      `${JSON.stringify({ mode: opts.mode, ...result }, null, 2)}\n`,
    );
  } else {
    process.stdout.write(markdownReport);
  }

  if (!result.ok && opts.mode === "blocking") {
    process.exit(1);
  }
}

const isMain =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMain) {
  await main();
}
