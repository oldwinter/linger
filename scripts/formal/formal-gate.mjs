#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { evaluateGobraStaticSubprocess } from "./gobra-rules.mjs";
import { spawnFormalProcess } from "./process-spawn.mjs";
import { normalizeLineEndings } from "./tlc-mutations.mjs";

const { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } = fs;

const ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const MANIFEST_PATH = path.join(
  ROOT,
  "scripts/formal/formal-gate.manifest.json",
);
const PASS_PATTERN = /^PASS\s+(\S+)$/gm;
const FAIL_PATTERN = /^(?:FAIL|ERROR|UNCHECKED)\s+(\S+)/gm;
const TOOL_PATTERN = /\b(TLC)\s+v([0-9]+\.[0-9]+\.[0-9]+)/;
const STATE_PATTERN =
  /Explored\s+([\d,]+)\s+distinct states\s+\(([\d,]+) generated(?:,\s+([\d,]+) left on queue)?\)/;
const VERDICT_PATTERN =
  /^Verdict:\s+(PASS|COUNTEREXAMPLE|UNCHECKED|ERROR)\s*$/m;
const COVERAGE_PATTERN =
  /^Coverage:\s+([\d,]+)\/([\d,]+)\s+actions hit\s+\(([\d,]+)\s+dead actions?\)\.$/m;
const UNCHECKED_LINE_PATTERN = /^UNCHECKED\b/m;
const ERROR_LINE_PATTERN = /^ERROR\b/m;
const MUTATION_KILLED_PATTERN = /^KILLED\s+(\S+)\s+->\s+(\S+)/gm;
const MUTATION_FAILED_PATTERN = /^FAILED\s+(\S+):\s*(.+)$/gm;
const MUTATION_SUMMARY_PATTERN = /^Killed\s+([\d,]+)\/([\d,]+)\s+mutations\.$/m;
const CROSSCHECK_REPORT_PATTERN = /^CROSSCHECK_REPORT\s+(.+)$/m;
const GOBRA_STATIC_SCRIPT = path.join(
  ROOT,
  "scripts/formal/gobra-trust-gate.mjs",
);
const TLA_TS_TOOL_PATTERN =
  /TLC2 Version\s+([0-9]+\.[0-9]+\.[0-9]+)\s+\(rev:\s*tla-ts\)/;
const TLA_TS_STATE_PATTERN =
  /([\d,]+) states generated, ([\d,]+) distinct states found, ([\d,]+) states left on queue\./;
const TLA_TS_COMPLETE_PATTERN =
  /Model checking completed\. No error has been found\./;
const INCOMPLETE_PATTERN =
  /\b(?:skipped|incomplete|partial)\b|tla-ts\s+(?:calls no|can't check|checks \d+ of \d+)/i;

function parseCount(value) {
  return Number(value.replaceAll(",", ""));
}

export function parseCheckOutput(output) {
  const normalized = normalizeLineEndings(output);
  const passed = [...normalized.matchAll(PASS_PATTERN)].map(
    (match) => match[1],
  );
  const failed = [...normalized.matchAll(FAIL_PATTERN)].map(
    (match) => match[1],
  );
  const tool = normalized.match(TOOL_PATTERN);
  const states = normalized.match(STATE_PATTERN);
  const verdictMatch = normalized.match(VERDICT_PATTERN);
  const coverageMatch = normalized.match(COVERAGE_PATTERN);
  const explicitVerdict = verdictMatch ? verdictMatch[1] : undefined;
  const uncheckedLine = UNCHECKED_LINE_PATTERN.test(normalized);
  const errorLine = ERROR_LINE_PATTERN.test(normalized);
  const verdict =
    explicitVerdict ??
    (uncheckedLine
      ? "UNCHECKED"
      : errorLine
        ? "ERROR"
        : failed.length > 0
          ? "COUNTEREXAMPLE"
          : undefined);

  return {
    passed,
    failed,
    incomplete: INCOMPLETE_PATTERN.test(normalized),
    unchecked: uncheckedLine || verdict === "UNCHECKED",
    verdict,
    tool: tool ? { name: tool[1], version: tool[2] } : undefined,
    states: states
      ? {
          distinct: parseCount(states[1]),
          generated: parseCount(states[2]),
          ...(states[3] !== undefined ? { left: parseCount(states[3]) } : {}),
        }
      : undefined,
    actionCoverage: coverageMatch
      ? {
          hit: parseCount(coverageMatch[1]),
          total: parseCount(coverageMatch[2]),
          dead: parseCount(coverageMatch[3]),
        }
      : undefined,
  };
}

export function parseMutationOutput(output) {
  const normalized = normalizeLineEndings(output);
  const killed = [...normalized.matchAll(MUTATION_KILLED_PATTERN)].map(
    (match) => ({
      id: match[1],
      violation: match[2],
    }),
  );
  const failed = [...normalized.matchAll(MUTATION_FAILED_PATTERN)].map(
    (match) => ({
      id: match[1],
      reason: match[2],
    }),
  );
  const summaryMatch = normalized.match(MUTATION_SUMMARY_PATTERN);
  return {
    killed,
    failed,
    summary: summaryMatch
      ? {
          killed: parseCount(summaryMatch[1]),
          total: parseCount(summaryMatch[2]),
        }
      : undefined,
  };
}

export function parseTlaTsOutput(output) {
  const normalized = normalizeLineEndings(output);
  const tool = normalized.match(TLA_TS_TOOL_PATTERN);
  const states = normalized.match(TLA_TS_STATE_PATTERN);
  return {
    complete: TLA_TS_COMPLETE_PATTERN.test(normalized),
    incomplete: INCOMPLETE_PATTERN.test(normalized),
    tool: tool ? { name: "tla-ts", version: tool[1] } : undefined,
    states: states
      ? {
          generated: parseCount(states[1]),
          distinct: parseCount(states[2]),
          left: parseCount(states[3]),
        }
      : undefined,
  };
}

export function validateCheckResult(model, result) {
  const errors = [];
  const expected = new Set(model.expectedChecks);
  const passed = new Set(result.passed);
  const missing = model.expectedChecks.filter((name) => !passed.has(name));
  const unexpected = result.passed.filter((name) => !expected.has(name));

  if (result.exitCode !== 0) {
    errors.push(`child exited with ${result.exitCode ?? "no status"}`);
  }
  if (result.error) errors.push(`child process error: ${result.error}`);
  if (result.incomplete) {
    errors.push("output reports skipped or incomplete coverage");
  }
  if (result.unchecked || result.verdict === "UNCHECKED") {
    errors.push("checker returned UNCHECKED verdict");
  }
  if (result.verdict === "ERROR") {
    errors.push("checker returned ERROR verdict");
  }
  if (result.verdict === "COUNTEREXAMPLE") {
    errors.push("checker returned COUNTEREXAMPLE verdict");
  }
  if (result.failed && result.failed.length > 0) {
    errors.push(
      `reported failed or errored checks: ${result.failed.join(", ")}`,
    );
  }
  if (missing.length > 0) {
    errors.push(`missing PASS results: ${missing.join(", ")}`);
  }
  if (unexpected.length > 0) {
    errors.push(`unexpected PASS results: ${unexpected.join(", ")}`);
  }
  if (!result.tool) errors.push("missing TLC tool/version metadata");
  if (result.tool && result.tool.name !== "TLC") {
    errors.push(`unexpected checker: ${result.tool.name}`);
  }
  if (result.tool && result.tool.version !== model.expectedToolVersion) {
    errors.push(
      `expected TLC v${model.expectedToolVersion}, got v${result.tool.version}`,
    );
  }
  if (!result.states) errors.push("missing state-count metadata");
  if (result.states && result.states.distinct < 1) {
    errors.push("distinct state count must be positive");
  }
  if (result.states && result.states.generated < result.states.distinct) {
    errors.push("generated state count is below distinct state count");
  }
  if (result.states && result.states.left !== 0) {
    errors.push(`state queue is not empty: ${result.states.left ?? "missing"}`);
  }
  if (!result.actionCoverage) {
    errors.push("missing action coverage metadata");
  } else {
    if (result.actionCoverage.dead > 0) {
      errors.push(`dead actions detected: ${result.actionCoverage.dead}`);
    }
    if (result.actionCoverage.total < 1) {
      errors.push("action coverage count must be positive");
    }
    if (result.actionCoverage.hit !== result.actionCoverage.total) {
      errors.push(
        `incomplete action coverage: ${result.actionCoverage.hit}/${result.actionCoverage.total} actions hit`,
      );
    }
  }
  if (
    !Array.isArray(model.expectedActions) ||
    model.expectedActions.length === 0
  ) {
    errors.push("manifest missing expectedActions inventory");
  } else if (
    result.actionCoverage &&
    result.actionCoverage.total !== model.expectedActions.length
  ) {
    errors.push(
      `expected ${model.expectedActions.length} covered actions, got ${result.actionCoverage.total}`,
    );
  }
  return errors;
}

export function validateMutationResult(model, result, expectedMutationIds) {
  const errors = [];
  if (result.exitCode !== 0) {
    errors.push(`mutation child exited with ${result.exitCode ?? "no status"}`);
  }
  if (result.error)
    errors.push(`mutation child process error: ${result.error}`);
  if (result.failed && result.failed.length > 0) {
    for (const item of result.failed) {
      errors.push(`mutation ${item.id} failed: ${item.reason}`);
    }
  }
  if (!result.summary) {
    errors.push("missing mutation summary metadata");
  } else {
    if (result.summary.total !== expectedMutationIds.length) {
      errors.push(
        `expected ${expectedMutationIds.length} mutations, got ${result.summary.total}`,
      );
    }
    if (result.summary.killed !== expectedMutationIds.length) {
      errors.push(
        `only ${result.summary.killed}/${expectedMutationIds.length} mutations were killed`,
      );
    }
  }
  const killedIds = new Set((result.killed ?? []).map((item) => item.id));
  const missing = expectedMutationIds.filter((id) => !killedIds.has(id));
  if (missing.length > 0) {
    errors.push(`missing KILLED results for mutations: ${missing.join(", ")}`);
  }
  return errors;
}

export function createCheckCommand(model) {
  return [process.execPath, path.resolve(ROOT, model.script)];
}

export function createMutationCommand(model) {
  return [process.execPath, path.resolve(ROOT, model.script), "--mutate"];
}

export function createCrosscheckCommand(model) {
  return [process.execPath, path.resolve(ROOT, model.crosscheck.script)];
}

export function parseCrosscheckOutput(output) {
  const normalized = normalizeLineEndings(output);
  const reportMatch = normalized.match(CROSSCHECK_REPORT_PATTERN);
  let report;
  let parseError;
  if (reportMatch) {
    try {
      report = JSON.parse(reportMatch[1]);
    } catch (error) {
      parseError = error instanceof Error ? error.message : String(error);
    }
  }
  const verdictMatch = normalized.match(
    /^Verdict:\s+(PASS|DISAGREES|ERROR)\s*$/m,
  );
  return {
    verdict: verdictMatch ? verdictMatch[1] : report?.verdict,
    report,
    parseError,
  };
}

export function validateCrosscheckResult(
  model,
  result,
  expectedToolVersion,
  crosscheckManifest = null,
) {
  const errors = [];
  if (result.exitCode !== 0) {
    errors.push(
      `crosscheck child exited with ${result.exitCode ?? "no status"}`,
    );
  }
  if (result.error) {
    errors.push(`crosscheck child process error: ${result.error}`);
  }
  if (result.parseError) {
    errors.push(`invalid CROSSCHECK_REPORT JSON: ${result.parseError}`);
  }
  if (!result.report || typeof result.report !== "object") {
    errors.push("missing CROSSCHECK_REPORT metadata");
    return errors;
  }
  const report = result.report;
  if (result.verdict !== "PASS" || report.verdict !== "PASS") {
    errors.push(
      `crosscheck returned ${result.verdict ?? report.verdict ?? "unknown"} verdict`,
    );
  }
  if (!report.tool || report.tool.name !== "TLC") {
    errors.push(
      `unexpected crosscheck tool: ${report.tool?.name ?? "missing"}`,
    );
  } else if (
    expectedToolVersion &&
    report.tool.version !== expectedToolVersion
  ) {
    errors.push(
      `expected crosscheck TLC v${expectedToolVersion}, got v${report.tool.version}`,
    );
  }
  const minTraces = model.crosscheck?.minTraces ?? 1;
  if (
    !Number.isSafeInteger(report.totalTraces) ||
    report.totalTraces < minTraces
  ) {
    errors.push(
      `insufficient crosscheck traces: got ${report.totalTraces ?? "missing"}, expected >= ${minTraces}`,
    );
  }
  if (report.agrees !== report.totalTraces) {
    errors.push(
      `not all real traces agreed: ${report.agrees ?? 0}/${report.totalTraces ?? 0} AGREES`,
    );
  }
  if ((report.disagrees ?? 0) > 0) {
    errors.push(`crosscheck reported ${report.disagrees} DISAGREES trace(s)`);
  }
  if ((report.errors ?? 0) > 0) {
    errors.push(`crosscheck reported ${report.errors} ERROR trace(s)`);
  }
  let effectiveManifest = crosscheckManifest;
  if (
    !effectiveManifest &&
    typeof model?.crosscheck?.manifest === "string" &&
    model.crosscheck.manifest.trim()
  ) {
    const manifestPath = path.resolve(ROOT, model.crosscheck.manifest);
    if (existsSync(manifestPath)) {
      try {
        effectiveManifest = JSON.parse(readFileSync(manifestPath, "utf8"));
      } catch (error) {
        errors.push(
          `invalid crosscheck manifest JSON (${model.crosscheck.manifest}): ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }
  const expectedProbeCount = Array.isArray(effectiveManifest?.negativeProbes)
    ? effectiveManifest.negativeProbes.length
    : null;
  const neg = report.negativeProbes;
  if (!neg || !Number.isSafeInteger(neg.total) || neg.total < 1) {
    errors.push("missing anti-vacuity negative probe results");
  } else {
    if (expectedProbeCount !== null && neg.total !== expectedProbeCount) {
      errors.push(
        `negative probe count mismatch: got ${neg.total}, expected ${expectedProbeCount} from crosscheck manifest`,
      );
    }
    if (neg.rejected !== neg.total) {
      errors.push(
        `only ${neg.rejected ?? 0}/${neg.total} negative probes rejected as DISAGREES`,
      );
    }
    if ((neg.vacuous ?? 0) > 0) {
      errors.push(
        `vacuous trace spec: ${neg.vacuous} negative probe(s) returned AGREES`,
      );
    }
    if ((neg.errors ?? 0) > 0) {
      errors.push(`${neg.errors} negative probe(s) returned ERROR`);
    }
  }
  const prefixes = report.negativeProbePrefixes;
  if (
    !prefixes ||
    typeof prefixes !== "object" ||
    !Number.isSafeInteger(prefixes.total)
  ) {
    errors.push("missing negativeProbePrefixes untampered-prefix results");
  } else {
    if (
      neg &&
      Number.isSafeInteger(neg.total) &&
      prefixes.total !== neg.total
    ) {
      errors.push(
        `negative probe untampered-prefix count mismatch: got ${prefixes.total}, expected ${neg.total}`,
      );
    }
    if (prefixes.agreed !== prefixes.total) {
      errors.push(
        `only ${prefixes.agreed ?? 0}/${prefixes.total} negative probe untampered prefixes agreed`,
      );
    }
    if ((prefixes.disagreed ?? 0) > 0) {
      errors.push(
        `${prefixes.disagreed} negative probe untampered prefix(es) returned DISAGREES`,
      );
    }
    if ((prefixes.errors ?? 0) > 0) {
      errors.push(
        `${prefixes.errors} negative probe untampered prefix(es) returned ERROR`,
      );
    }
  }
  const requiredActions = Array.isArray(effectiveManifest?.requiredActions)
    ? effectiveManifest.requiredActions
    : Array.isArray(model?.crosscheck?.requiredActions)
      ? model.crosscheck.requiredActions
      : [];
  const minDistinctRequired = Number.isSafeInteger(
    effectiveManifest?.minDistinctActionsCovered,
  )
    ? effectiveManifest.minDistinctActionsCovered
    : Number.isSafeInteger(model?.crosscheck?.minDistinctActionsCovered)
      ? model.crosscheck.minDistinctActionsCovered
      : null;
  const requiresActionCoverage =
    requiredActions.length > 0 || minDistinctRequired !== null;
  const cov = report.actionCoverage;
  if (requiresActionCoverage) {
    if (!cov || typeof cov !== "object") {
      errors.push(
        "missing required crosscheck actionCoverage metadata (manifest enforces action coverage)",
      );
    } else {
      if (cov.ok !== true) {
        errors.push(
          `crosscheck action coverage failed (distinct=${cov.distinctCovered ?? 0}, missing=${Array.isArray(cov.missingRequired) ? cov.missingRequired.join(",") : "unknown"})`,
        );
      }
      if (!Array.isArray(cov.missingRequired)) {
        errors.push(
          "crosscheck actionCoverage missing required missingRequired array",
        );
      } else if (cov.missingRequired.length > 0) {
        errors.push(
          `contradictory crosscheck actionCoverage: missingRequired is non-empty (${cov.missingRequired.join(",")})`,
        );
      }
      if (requiredActions.length > 0) {
        if (cov.requiredTotal !== requiredActions.length) {
          errors.push(
            `crosscheck action coverage requiredTotal mismatch: got ${cov.requiredTotal ?? "missing"}, expected ${requiredActions.length}`,
          );
        }
        if (
          !Number.isSafeInteger(cov.distinctCovered) ||
          cov.distinctCovered < requiredActions.length
        ) {
          errors.push(
            `contradictory crosscheck actionCoverage: distinctCovered=${cov.distinctCovered ?? "missing"} < requiredActions=${requiredActions.length}`,
          );
        }
        if (
          cov.coveredRequired !== undefined &&
          (!Number.isSafeInteger(cov.coveredRequired) ||
            cov.coveredRequired !== requiredActions.length ||
            (Array.isArray(cov.missingRequired) &&
              cov.coveredRequired !==
                cov.requiredTotal - cov.missingRequired.length))
        ) {
          errors.push(
            `contradictory crosscheck actionCoverage: coveredRequired=${cov.coveredRequired} disagrees with requiredTotal/missingRequired`,
          );
        }
      }
      if (
        minDistinctRequired !== null &&
        (!Number.isSafeInteger(cov.distinctCovered) ||
          cov.distinctCovered < minDistinctRequired)
      ) {
        errors.push(
          `crosscheck distinct action coverage too low: got ${cov.distinctCovered ?? "missing"}, expected >= ${minDistinctRequired}`,
        );
      }
    }
  } else if (cov && typeof cov === "object") {
    if (cov.ok === false) {
      errors.push(
        `crosscheck action coverage failed (distinct=${cov.distinctCovered ?? 0}, missing=${Array.isArray(cov.missingRequired) ? cov.missingRequired.join(",") : "unknown"})`,
      );
    }
    if (Array.isArray(cov.missingRequired) && cov.missingRequired.length > 0) {
      errors.push(
        `contradictory crosscheck actionCoverage: missingRequired is non-empty (${cov.missingRequired.join(",")})`,
      );
    }
    if (
      Number.isSafeInteger(cov.requiredTotal) &&
      cov.requiredTotal > 0 &&
      Number.isSafeInteger(cov.distinctCovered) &&
      cov.distinctCovered < cov.requiredTotal &&
      (!Array.isArray(cov.missingRequired) || cov.missingRequired.length === 0)
    ) {
      errors.push(
        `contradictory crosscheck actionCoverage: distinctCovered=${cov.distinctCovered} < requiredTotal=${cov.requiredTotal}`,
      );
    }
  }
  if (Array.isArray(report.failureReasons)) {
    for (const reason of report.failureReasons) {
      errors.push(reason);
    }
  }
  return errors;
}

function findUpFile(startDir, relPath) {
  for (let dir = path.resolve(startDir); ; ) {
    const candidate = path.join(dir, relPath);
    try {
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      // Keep walking upward toward the filesystem root.
    }
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

export function createTlaTsCommand(model, manifest, options = {}) {
  const repoRoot = options.repoRoot ?? ROOT;
  const platform = options.platform ?? process.platform;
  const execPath = options.execPath ?? process.execPath;
  const tlaArgs = [
    path.resolve(repoRoot, model.script),
    "-noTE",
    "-frame",
    "-seed",
    String(manifest.tlaTs.seed),
    "-fp",
    String(manifest.tlaTs.fingerprintPolynomial),
  ];
  const cliScript = findUpFile(repoRoot, "node_modules/tla/dist/cli.js");
  if (cliScript) return [execPath, cliScript, ...tlaArgs];
  const binRel = `node_modules/.bin/${platform === "win32" ? "tla.cmd" : "tla"}`;
  return [
    findUpFile(repoRoot, binRel) ?? path.join(repoRoot, binRel),
    ...tlaArgs,
  ];
}

function parseCliArgs(argv) {
  const mutateAll = argv.includes("--mutate");
  const crosscheck = argv.includes("--crosscheck");
  const index = argv.indexOf("--report");
  let reportPath = process.env.FORMAL_GATE_REPORT;
  if (index !== -1) {
    reportPath = argv[index + 1];
    if (!reportPath || reportPath.startsWith("-")) {
      throw new Error("--report requires a file path");
    }
  }
  return { reportPath, mutateAll, crosscheck };
}

function spawnAsync(command) {
  return spawnFormalProcess(command, { cwd: ROOT });
}

async function mapWithConcurrency(items, concurrency, fn) {
  const limit = Math.max(1, Math.min(concurrency, items.length || 1));
  const results = new Array(items.length);
  let nextIndex = 0;

  async function worker() {
    while (nextIndex < items.length) {
      const current = nextIndex;
      nextIndex += 1;
      results[current] = await fn(items[current], current);
    }
  }

  await Promise.all(Array.from({ length: limit }, () => worker()));
  return results;
}

async function runModel(model) {
  const command = createCheckCommand(model);
  const child = await spawnAsync(command);
  const result = {
    ...parseCheckOutput(child.output),
    exitCode: child.exitCode,
    error: child.error,
  };
  return { command, output: child.output, result };
}

async function runModelMutations(model) {
  const command = createMutationCommand(model);
  const manifestPath = path.resolve(ROOT, model.mutations);
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const expectedIds = Array.isArray(manifest.mutations)
    ? manifest.mutations.map((entry) => entry.id)
    : [];
  const child = await spawnAsync(command);
  const result = {
    ...parseMutationOutput(child.output),
    exitCode: child.exitCode,
    error: child.error,
  };
  const errors = validateMutationResult(model, result, expectedIds);
  return { command, output: child.output, expectedIds, result, errors };
}

async function runModelCrosscheck(model, expectedToolVersion) {
  const command = createCrosscheckCommand(model);
  let crosscheckManifest = null;
  const manifestErrors = [];
  if (model.crosscheck?.manifest) {
    const manifestPath = path.resolve(ROOT, model.crosscheck.manifest);
    try {
      crosscheckManifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    } catch (error) {
      manifestErrors.push(
        `cannot read crosscheck manifest (${model.crosscheck.manifest}): ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  const child = await spawnAsync(command);
  const result = {
    ...parseCrosscheckOutput(child.output),
    exitCode: child.exitCode,
    error: child.error,
  };
  const errors = [
    ...manifestErrors,
    ...validateCrosscheckResult(
      model,
      result,
      expectedToolVersion,
      crosscheckManifest,
    ),
  ];
  return { command, output: child.output, result, errors };
}

async function runTlaTsModel(model, manifest) {
  const command = createTlaTsCommand(model, manifest);
  const child = await spawnAsync(command);
  const parsed = parseTlaTsOutput(child.output);
  const errors = [];
  if (child.exitCode !== 0) {
    errors.push(`child exited with ${child.exitCode ?? "no status"}`);
  }
  if (child.error) errors.push(`child process error: ${child.error}`);
  if (!parsed.complete) {
    errors.push("missing successful model-check completion");
  }
  if (parsed.incomplete) {
    errors.push("output reports skipped or incomplete coverage");
  }
  if (!parsed.tool) errors.push("missing TLA-ts tool/version metadata");
  if (parsed.tool && parsed.tool.version !== manifest.tlaTs.version) {
    errors.push(
      `expected TLA-ts v${manifest.tlaTs.version}, got v${parsed.tool.version}`,
    );
  }
  if (!parsed.states) errors.push("missing TLA-ts state-count metadata");
  if (parsed.states && parsed.states.left !== 0) {
    errors.push(`state queue is not empty: ${parsed.states.left}`);
  }
  if (parsed.states && parsed.states.distinct < 1) {
    errors.push("distinct state count must be positive");
  }
  return {
    command,
    output: child.output,
    parsed,
    errors,
  };
}

async function runAndReportGobraStatic(gobraStaticCommand) {
  const child = await spawnAsync(gobraStaticCommand);
  const gobraStatic = evaluateGobraStaticSubprocess(child, gobraStaticCommand);
  const record = gobraStatic.record;
  if (record.errors.length > 0) {
    console.error("FAIL gobra:static");
    for (const error of record.errors) console.error(`  ${error}`);
    if (gobraStatic.output.trim()) console.error(gobraStatic.output.trim());
  } else {
    console.log(
      `PASS gobra:static files=${record.verifiedFiles} functions=${record.exportedFunctions} spots=${record.spots} refuted_twins=${record.refutedTwins} mutants=${record.mutants}`,
    );
  }
  return record;
}

export function loadManifest() {
  return JSON.parse(readFileSync(MANIFEST_PATH, "utf8"));
}

export async function runFormalGate({
  manifest = loadManifest(),
  reportPath,
  mutateAll = false,
  crosscheck = false,
  gobraStaticCommand = [process.execPath, GOBRA_STATIC_SCRIPT, "--static-only"],
} = {}) {
  const startedAt = new Date().toISOString();
  const concurrency = Math.min(3, os.availableParallelism());

  if (crosscheck) {
    const crosscheckModels = manifest.models.filter((model) =>
      Boolean(model.crosscheck?.script),
    );
    let hasErrors = crosscheckModels.length === 0;
    console.log(
      `Formal verification crosscheck gate (${crosscheckModels.length} suite(s), TLC v${manifest.checker.version})`,
    );
    if (crosscheckModels.length === 0) {
      console.error(
        "FAIL crosscheck: no models with crosscheck configuration in formal-gate.manifest.json",
      );
    }

    // Run crosscheck suites sequentially at the outer level so each suite can use
    // its own bounded TLC worker pool without oversubscribing Vitest + JVM.
    const crosscheckChecks = [];
    for (const model of crosscheckModels) {
      const execution = await runModelCrosscheck(
        model,
        manifest.checker.version,
      );
      if (execution.errors.length > 0) hasErrors = true;
      const summary = execution.result.report;
      const record = {
        id: model.id,
        crosscheckManifest: model.crosscheck.manifest,
        command: execution.command,
        tool: summary?.tool ?? null,
        minTraces: model.crosscheck.minTraces ?? summary?.minTraces ?? null,
        totalTraces: summary?.totalTraces ?? 0,
        agrees: summary?.agrees ?? 0,
        disagrees: summary?.disagrees ?? 0,
        errorsCount: summary?.errors ?? 0,
        negativeProbes: summary?.negativeProbes ?? null,
        negativeProbePrefixes: summary?.negativeProbePrefixes ?? null,
        actionCoverage: summary?.actionCoverage ?? null,
        durationMs: summary?.durationMs ?? null,
        recorderDurationMs: summary?.recorderDurationMs ?? null,
        replayDurationMs: summary?.replayDurationMs ?? null,
        verdict: execution.errors.length === 0 ? "PASS" : "FAIL",
        errors: execution.errors,
        exitCode: execution.result.exitCode,
      };
      crosscheckChecks.push(record);
      if (execution.errors.length === 0) {
        const neg = record.negativeProbes;
        console.log(
          `PASS ${model.id}:crosscheck TLC@${record.tool.version} traces=${record.agrees}/${record.totalTraces} AGREES (0 DISAGREES, 0 ERROR) negative_probes=${neg.rejected}/${neg.total} DISAGREES timing=${record.durationMs}ms (recorder=${record.recorderDurationMs}ms, replay=${record.replayDurationMs}ms)`,
        );
      } else {
        console.error(`FAIL ${model.id}:crosscheck`);
        for (const error of execution.errors) console.error(`  ${error}`);
        if (execution.output.trim()) console.error(execution.output.trim());
      }
    }

    const gobraStaticCheck = await runAndReportGobraStatic(gobraStaticCommand);
    if (gobraStaticCheck.errors.length > 0) hasErrors = true;

    const report = {
      schemaVersion: manifest.schemaVersion,
      startedAt,
      checker: manifest.checker,
      tlaTs: manifest.tlaTs,
      models: [],
      tlaTsModels: [],
      mutationChecks: [],
      crosscheckChecks,
      gobraStaticCheck,
    };
    const serialized = JSON.stringify(report);
    console.log(`FORMAL_GATE_REPORT ${serialized}`);
    if (reportPath) {
      const destination = path.resolve(ROOT, reportPath);
      mkdirSync(path.dirname(destination), { recursive: true });
      writeFileSync(destination, `${JSON.stringify(report, null, 2)}\n`);
      console.log(
        `Wrote formal gate report to ${path.relative(ROOT, destination)}`,
      );
    }
    return { report, ok: !hasErrors };
  }

  const selectedMutationModels = manifest.models.filter(
    (model) =>
      Boolean(model.mutations) &&
      (mutateAll || model.runMutationsInDefaultGate === true),
  );

  let hasErrors = false;

  console.log(
    `Formal verification gate (${manifest.models.length} TLC models, ${manifest.tlaTs.models.length} TLA-ts models, ${selectedMutationModels.length} mutation suite(s), concurrency=${concurrency})`,
  );
  console.log(
    `Trace policy: ${manifest.checker.tracePolicy}. Seed: ${manifest.checker.seed}.`,
  );
  console.log(
    `TLA-ts: ${manifest.tlaTs.package}@${manifest.tlaTs.version} seed=${manifest.tlaTs.seed}.`,
  );

  // Schedule TLC model checks and selected mutation suites together under bounded parallelism.
  const tlcJobs = [
    ...manifest.models.map((model, index) => ({
      kind: "model",
      index,
      model,
    })),
    ...selectedMutationModels.map((model, index) => ({
      kind: "mutation",
      index,
      model,
    })),
  ];

  const tlcResultsPromise = mapWithConcurrency(
    tlcJobs,
    concurrency,
    async (job) => {
      if (job.kind === "model") {
        const configuredModel = {
          ...job.model,
          expectedToolVersion: manifest.checker.version,
        };
        const execution = await runModel(configuredModel);
        const errors = validateCheckResult(configuredModel, execution.result);
        return { ...job, execution, errors };
      }
      const execution = await runModelMutations(job.model);
      return { ...job, execution, errors: execution.errors };
    },
  );

  const tlaTsResultsPromise = mapWithConcurrency(
    manifest.tlaTs.models,
    concurrency,
    async (model) => {
      const execution = await runTlaTsModel(model, manifest);
      return { model, execution };
    },
  );

  const [tlcJobResults, tlaTsJobResults, gobraStaticCheck] = await Promise.all([
    tlcResultsPromise,
    tlaTsResultsPromise,
    runAndReportGobraStatic(gobraStaticCommand),
  ]);

  const models = [];
  const mutationChecks = [];

  for (const item of tlcJobResults) {
    if (item.kind !== "model") continue;
    const { model, execution, errors } = item;
    if (errors.length > 0) hasErrors = true;
    const verdict =
      errors.length === 0 ? "PASS" : (execution.result.verdict ?? "ERROR");
    const record = {
      id: model.id,
      skill: model.skill,
      command: execution.command,
      tool: execution.result.tool,
      seed: manifest.checker.seed,
      states: execution.result.states,
      leftOnQueue: execution.result.states?.left ?? null,
      verdict,
      actionCoverage: execution.result.actionCoverage,
      expectedChecks: model.expectedChecks,
      passedChecks: execution.result.passed,
      coverage: errors.length === 0 ? "complete" : "incomplete",
      errors,
      exitCode: execution.result.exitCode,
    };
    models.push(record);
    if (errors.length === 0) {
      const covSuffix = record.actionCoverage
        ? ` actions=${record.actionCoverage.hit}/${record.actionCoverage.total} dead=${record.actionCoverage.dead}`
        : "";
      console.log(
        `PASS ${model.id} ${execution.result.tool.name}@${execution.result.tool.version} seed=${manifest.checker.seed} states=${execution.result.states.distinct} distinct/${execution.result.states.generated} generated left=${record.leftOnQueue}${covSuffix} coverage=${record.coverage}`,
      );
    } else {
      console.error(`FAIL ${model.id} verdict=${verdict}`);
      for (const error of errors) console.error(`  ${error}`);
      if (execution.output.trim()) console.error(execution.output.trim());
    }
  }

  for (const item of tlcJobResults) {
    if (item.kind !== "mutation") continue;
    const { model, execution, errors } = item;
    if (errors.length > 0) hasErrors = true;
    const record = {
      id: model.id,
      mutationsManifest: model.mutations,
      command: execution.command,
      expectedMutations: execution.expectedIds.length,
      killedMutations: execution.result.killed.length,
      verdict: errors.length === 0 ? "PASS" : "FAIL",
      errors,
      exitCode: execution.result.exitCode,
    };
    mutationChecks.push(record);
    if (errors.length === 0) {
      console.log(
        `PASS ${model.id}:mutations killed=${record.killedMutations}/${record.expectedMutations}`,
      );
    } else {
      console.error(`FAIL ${model.id}:mutations`);
      for (const error of errors) console.error(`  ${error}`);
      if (execution.output.trim()) console.error(execution.output.trim());
    }
  }

  const tlaTsModels = [];
  for (const { model, execution } of tlaTsJobResults) {
    if (execution.errors.length > 0) hasErrors = true;
    const record = {
      id: model.id,
      script: model.script,
      command: execution.command,
      tool: execution.parsed.tool,
      seed: manifest.tlaTs.seed,
      states: execution.parsed.states,
      coverage: execution.errors.length === 0 ? "complete" : "incomplete",
      errors: execution.errors,
      exitCode: execution.errors.length === 0 ? 0 : 1,
    };
    tlaTsModels.push(record);
    if (execution.errors.length === 0) {
      console.log(
        `PASS ${model.id} ${execution.parsed.tool.name}@${execution.parsed.tool.version} seed=${manifest.tlaTs.seed} states=${execution.parsed.states.distinct} distinct/${execution.parsed.states.generated} generated coverage=${record.coverage}`,
      );
    } else {
      console.error(`FAIL ${model.id}`);
      for (const error of execution.errors) console.error(`  ${error}`);
      if (execution.output.trim()) console.error(execution.output.trim());
    }
  }

  if (gobraStaticCheck.errors.length > 0) hasErrors = true;

  const report = {
    schemaVersion: manifest.schemaVersion,
    startedAt,
    checker: manifest.checker,
    tlaTs: manifest.tlaTs,
    models,
    tlaTsModels,
    mutationChecks,
    gobraStaticCheck,
  };
  const serialized = JSON.stringify(report);
  console.log(`FORMAL_GATE_REPORT ${serialized}`);
  if (reportPath) {
    const destination = path.resolve(ROOT, reportPath);
    mkdirSync(path.dirname(destination), { recursive: true });
    writeFileSync(destination, `${JSON.stringify(report, null, 2)}\n`);
    console.log(
      `Wrote formal gate report to ${path.relative(ROOT, destination)}`,
    );
  }
  return { report, ok: !hasErrors };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    const { reportPath, mutateAll, crosscheck } = parseCliArgs(
      process.argv.slice(2),
    );
    const { ok } = await runFormalGate({ reportPath, mutateAll, crosscheck });
    process.exitCode = ok ? 0 : 1;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
