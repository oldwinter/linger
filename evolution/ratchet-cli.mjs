#!/usr/bin/env node
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

import {
  DEFAULT_POLICY_PATH,
  compareScorecards,
  loadPolicy,
} from "./schema.mjs";

export const EXIT_CODE_KEEP = 0;
export const EXIT_CODE_REVERT = 1;
export const EXIT_CODE_HOLD_FOR_HUMAN = 10;

export function readScorecardFile(filePath) {
  const resolved = path.resolve(filePath);
  const raw = readFileSync(resolved, "utf8").trim();
  if (!raw) {
    throw new Error(`Scorecard file is empty: ${resolved}`);
  }
  if (resolved.endsWith(".jsonl")) {
    const lines = raw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    if (lines.length === 0) {
      throw new Error(`JSONL scorecard file contains no records: ${resolved}`);
    }
    return JSON.parse(lines[lines.length - 1]);
  }
  return JSON.parse(raw);
}

export function decisionExitCode(decision) {
  switch (decision) {
    case "keep":
      return EXIT_CODE_KEEP;
    case "hold_for_human":
      return EXIT_CODE_HOLD_FOR_HUMAN;
    case "revert":
      return EXIT_CODE_REVERT;
    default:
      return EXIT_CODE_REVERT;
  }
}

export function runRatchet(options) {
  const baseline = readScorecardFile(options.baseline);
  const candidate = readScorecardFile(options.candidate);
  const policy = loadPolicy(options.policy ?? DEFAULT_POLICY_PATH);
  const comparison = compareScorecards(baseline, candidate, policy, {
    allowNeutralFix: Boolean(options.allowNeutralFix),
  });
  return {
    comparison,
    exitCode: decisionExitCode(comparison.decision),
  };
}

export function parseRatchetArgs(argv) {
  const options = {
    allowNeutralFix: false,
    json: false,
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
      case "--baseline":
        options.baseline = nextValue();
        break;
      case "--candidate":
        options.candidate = nextValue();
        break;
      case "--policy":
        options.policy = nextValue();
        break;
      case "--markdown-out":
        options.markdownOut = nextValue();
        break;
      case "--allow-neutral-fix":
        options.allowNeutralFix = true;
        break;
      case "--json":
        options.json = true;
        break;
      case "--help":
      case "-h":
        options.help = true;
        break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (!options.help) {
    if (!options.baseline) {
      throw new Error("--baseline <path> is required");
    }
    if (!options.candidate) {
      throw new Error("--candidate <path> is required");
    }
  }

  return options;
}

function usageText() {
  return [
    "Usage: node evolution/ratchet-cli.mjs --baseline <path> --candidate <path> [options]",
    "  --baseline <path>        Baseline scorecard (.json or last line of .jsonl)",
    "  --candidate <path>       Candidate scorecard (.json or last line of .jsonl)",
    "  --policy <path>          Policy JSON path (default: evolution/policy.json)",
    "  --allow-neutral-fix      Allow keep within hold band for verified bug fixes",
    "  --markdown-out <path>    Write Markdown delta summary to file",
    "  --json                   Emit machine-readable JSON comparison to stdout",
    "Exit codes: 0 = keep, 10 = hold_for_human, 1 = revert or error",
  ].join("\n");
}

function main() {
  let options;
  try {
    options = parseRatchetArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(
      `${error instanceof Error ? error.message : String(error)}\n${usageText()}\n`,
    );
    process.exit(EXIT_CODE_REVERT);
  }

  if (options.help) {
    process.stdout.write(`${usageText()}\n`);
    return;
  }

  try {
    const { comparison, exitCode } = runRatchet(options);
    if (options.markdownOut) {
      const mdPath = path.resolve(options.markdownOut);
      mkdirSync(path.dirname(mdPath), { recursive: true });
      writeFileSync(mdPath, comparison.summary_markdown, "utf8");
    }
    if (options.json) {
      process.stdout.write(`${JSON.stringify(comparison, null, 2)}\n`);
    } else {
      process.stdout.write(comparison.summary_markdown);
    }
    process.exitCode = exitCode;
  } catch (error) {
    process.stderr.write(
      `ratchet-cli failed: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exit(EXIT_CODE_REVERT);
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  main();
}
