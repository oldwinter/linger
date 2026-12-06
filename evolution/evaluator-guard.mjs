#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

import { DEFAULT_POLICY_PATH, loadPolicy } from "./schema.mjs";

export const EXIT_CODE_OK = 0;
export const EXIT_CODE_ERROR = 1;
export const EXIT_CODE_BLOCKED = 2;
export const DEFAULT_APPROVAL_LABEL = "evolution-evaluator-approved";

export function normalizeRepoPath(filePath) {
  return String(filePath ?? "")
    .trim()
    .replaceAll("\\", "/")
    .replace(/^\.\//, "")
    .replace(/^\/+/, "");
}

function globToRegExp(pattern) {
  let regex = "^";
  for (let index = 0; index < pattern.length; index += 1) {
    const ch = pattern[index];
    if (ch === "*") {
      if (pattern[index + 1] === "*") {
        if (pattern[index + 2] === "/") {
          regex += "(?:.*/)?";
          index += 2;
        } else {
          regex += ".*";
          index += 1;
        }
      } else {
        regex += "[^/]*";
      }
    } else if (ch === "?") {
      regex += "[^/]";
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      regex += `\\${ch}`;
    } else {
      regex += ch;
    }
  }
  regex += "$";
  return new RegExp(regex);
}

export function matchesProtectedPattern(filePath, pattern) {
  const normalizedFile = normalizeRepoPath(filePath);
  const normalizedPattern = normalizeRepoPath(pattern);
  if (!normalizedFile || !normalizedPattern) return false;

  if (normalizedPattern.endsWith("/")) {
    const dirNoSlash = normalizedPattern.slice(0, -1);
    return (
      normalizedFile.startsWith(normalizedPattern) ||
      normalizedFile === dirNoSlash
    );
  }

  if (normalizedPattern.includes("*") || normalizedPattern.includes("?")) {
    return globToRegExp(normalizedPattern).test(normalizedFile);
  }

  return (
    normalizedFile === normalizedPattern ||
    normalizedFile.startsWith(`${normalizedPattern}/`)
  );
}

export function isApprovalGranted(
  approvedLabelInput,
  requiredLabel = DEFAULT_APPROVAL_LABEL,
) {
  if (typeof approvedLabelInput === "boolean") {
    return approvedLabelInput;
  }
  if (approvedLabelInput === null || approvedLabelInput === undefined) {
    return false;
  }
  const trimmed = String(approvedLabelInput).trim();
  if (!trimmed) return false;

  const lower = trimmed.toLowerCase();
  if (lower === "true" || lower === "1" || lower === "yes") return true;
  if (lower === "false" || lower === "0" || lower === "no") return false;

  if (trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        return parsed.some((entry) => {
          if (typeof entry === "string") return entry.trim() === requiredLabel;
          if (entry && typeof entry.name === "string") {
            return entry.name.trim() === requiredLabel;
          }
          return false;
        });
      }
    } catch {
      return false;
    }
  }

  const tokens = trimmed
    .split(/[\s,]+/)
    .map((token) => token.trim())
    .filter(Boolean);
  return tokens.includes(requiredLabel);
}

export function evaluateGuard({ changedFiles, policy, approvedLabel = false }) {
  const patterns = Array.isArray(policy?.protected_evaluator_paths)
    ? policy.protected_evaluator_paths
    : [];
  const requiredLabel = policy?.approval_label || DEFAULT_APPROVAL_LABEL;
  const approved = isApprovalGranted(approvedLabel, requiredLabel);

  const uniqueFiles = [
    ...new Set(changedFiles.map(normalizeRepoPath).filter(Boolean)),
  ].sort();

  const matched = [];
  for (const file of uniqueFiles) {
    const matchingPatterns = patterns.filter((pattern) =>
      matchesProtectedPattern(file, pattern),
    );
    if (matchingPatterns.length > 0) {
      matched.push({ file, patterns: matchingPatterns });
    }
  }

  if (matched.length === 0) {
    return {
      status: "clean",
      allowed: true,
      approved,
      required_label: requiredLabel,
      checked_files_count: uniqueFiles.length,
      protected_files_touched: [],
      matches: [],
      exitCode: EXIT_CODE_OK,
    };
  }

  const touchedFiles = matched.map((entry) => entry.file);
  if (approved) {
    return {
      status: "approved",
      allowed: true,
      approved: true,
      required_label: requiredLabel,
      checked_files_count: uniqueFiles.length,
      protected_files_touched: touchedFiles,
      matches: matched,
      exitCode: EXIT_CODE_OK,
    };
  }

  return {
    status: "blocked",
    allowed: false,
    approved: false,
    required_label: requiredLabel,
    checked_files_count: uniqueFiles.length,
    protected_files_touched: touchedFiles,
    matches: matched,
    action: `Revert edits to protected evaluator paths or obtain human approval with label "${requiredLabel}".`,
    exitCode: EXIT_CODE_BLOCKED,
  };
}

export function listChangedFilesFromGit({ base, head = "HEAD", cwd }) {
  let diffBase = base;
  try {
    const mergeBase = execFileSync(
      "git",
      ["merge-base", `${base}^{commit}`, `${head}^{commit}`],
      {
        cwd,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      },
    ).trim();
    if (mergeBase) {
      diffBase = mergeBase;
    }
  } catch {
    // Fall back to direct tree diff if refs have no common ancestor.
  }

  const diffOutput = execFileSync(
    "git",
    [
      "-c",
      "core.quotePath=false",
      "diff",
      "-z",
      "--name-only",
      "--no-renames",
      diffBase,
      head,
    ],
    {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 64 * 1024 * 1024,
    },
  );

  return diffOutput.split("\0").filter(Boolean);
}

export function readFilesFromSource(filesFrom) {
  const raw =
    filesFrom === "-"
      ? readFileSync(0, "utf8")
      : readFileSync(path.resolve(filesFrom), "utf8");
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

export function parseGuardArgs(argv) {
  const options = {
    head: "HEAD",
    approvedLabel: false,
    repoRoot: process.cwd(),
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const nextValue = () => {
      index += 1;
      if (index >= argv.length) {
        throw new Error(`${arg} requires a value`);
      }
      return argv[index];
    };

    switch (arg) {
      case "--base":
        options.base = nextValue();
        break;
      case "--head":
        options.head = nextValue();
        break;
      case "--policy":
        options.policy = nextValue();
        break;
      case "--approved-label":
        options.approvedLabel = nextValue();
        break;
      case "--files-from":
        options.filesFrom = nextValue();
        break;
      case "--repo-root":
        options.repoRoot = nextValue();
        break;
      case "--help":
      case "-h":
        options.help = true;
        break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (!options.help && !options.filesFrom && !options.base) {
    throw new Error("Pass either --base <ref> or --files-from <path|->");
  }

  return options;
}

function usageText() {
  return [
    "Usage: node evolution/evaluator-guard.mjs (--base <ref> [--head <ref>] | --files-from <path|->) [options]",
    "  --base <ref>                   Base git ref to diff against",
    "  --head <ref>                   Head git ref (default: HEAD)",
    "  --policy <path>                Policy JSON path (default: evolution/policy.json)",
    "  --approved-label <bool|list>   Explicit boolean or PR label list/JSON array",
    "  --files-from <path|->          Read changed file list from file or stdin (-)",
    "  --repo-root <path>             Repository root directory (default: cwd)",
    "Exit codes: 0 = clean or approved, 2 = blocked, 1 = error",
  ].join("\n");
}

function main() {
  let options;
  try {
    options = parseGuardArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(
      `${error instanceof Error ? error.message : String(error)}\n${usageText()}\n`,
    );
    process.exit(EXIT_CODE_ERROR);
  }

  if (options.help) {
    process.stdout.write(`${usageText()}\n`);
    return;
  }

  try {
    const policy = loadPolicy(options.policy ?? DEFAULT_POLICY_PATH);
    const changedFiles = options.filesFrom
      ? readFilesFromSource(options.filesFrom)
      : listChangedFilesFromGit({
          base: options.base,
          head: options.head,
          cwd: path.resolve(options.repoRoot),
        });
    const result = evaluateGuard({
      changedFiles,
      policy,
      approvedLabel: options.approvedLabel,
    });
    const { exitCode, ...payload } = result;
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    if (exitCode === EXIT_CODE_BLOCKED) {
      process.stderr.write(
        `Evaluator guard blocked: protected paths touched (${payload.protected_files_touched.join(", ")}). ${payload.action}\n`,
      );
    }
    process.exitCode = exitCode;
  } catch (error) {
    process.stderr.write(
      `evaluator-guard failed: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exit(EXIT_CODE_ERROR);
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  main();
}
