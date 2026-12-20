#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const MANIFEST_PATH = path.join(
  ROOT,
  "scripts/formal/formal-gate.manifest.json",
);
const PASS_PATTERN = /^PASS\s+(\S+)$/gm;
const FAIL_PATTERN = /^(?:FAIL|ERROR)\s+(\S+)/gm;
const TOOL_PATTERN = /\b(TLC)\s+v([0-9]+\.[0-9]+\.[0-9]+)/;
const STATE_PATTERN =
  /Explored\s+([\d,]+)\s+distinct states\s+\(([\d,]+) generated\)/;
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
  const passed = [...output.matchAll(PASS_PATTERN)].map((match) => match[1]);
  const failed = [...output.matchAll(FAIL_PATTERN)].map((match) => match[1]);
  const tool = output.match(TOOL_PATTERN);
  const states = output.match(STATE_PATTERN);
  return {
    passed,
    failed,
    incomplete: INCOMPLETE_PATTERN.test(output),
    tool: tool ? { name: tool[1], version: tool[2] } : undefined,
    states: states
      ? { distinct: parseCount(states[1]), generated: parseCount(states[2]) }
      : undefined,
  };
}

export function parseTlaTsOutput(output) {
  const tool = output.match(TLA_TS_TOOL_PATTERN);
  const states = output.match(TLA_TS_STATE_PATTERN);
  return {
    complete: TLA_TS_COMPLETE_PATTERN.test(output),
    incomplete: INCOMPLETE_PATTERN.test(output),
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
  if (result.incomplete)
    errors.push("output reports skipped or incomplete coverage");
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
  return errors;
}

export function createCheckCommand(model) {
  return [process.execPath, path.join(ROOT, model.script)];
}

export function createTlaTsCommand(model, manifest) {
  const binary = path.join(
    ROOT,
    "node_modules",
    ".bin",
    process.platform === "win32" ? "tla.cmd" : "tla",
  );
  return [
    binary,
    path.join(ROOT, model.script),
    "-noTE",
    "-frame",
    "-seed",
    manifest.tlaTs.seed,
    "-fp",
    String(manifest.tlaTs.fingerprintPolynomial),
  ];
}

function parseReportPath(argv) {
  const index = argv.indexOf("--report");
  if (index === -1) return process.env.FORMAL_GATE_REPORT;
  const reportPath = argv[index + 1];
  if (!reportPath || reportPath.startsWith("-")) {
    throw new Error("--report requires a file path");
  }
  return reportPath;
}

function runModel(model) {
  const command = createCheckCommand(model);
  const child = spawnSync(command[0], command.slice(1), {
    cwd: ROOT,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  const output = `${child.stdout ?? ""}${child.stderr ?? ""}`;
  const result = {
    ...parseCheckOutput(output),
    exitCode: child.status,
    error: child.error?.message,
  };
  return { command, output, result };
}

function runTlaTsModel(model, manifest) {
  const command = createTlaTsCommand(model, manifest);
  const child = spawnSync(command[0], command.slice(1), {
    cwd: ROOT,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  const output = `${child.stdout ?? ""}${child.stderr ?? ""}`;
  const parsed = parseTlaTsOutput(output);
  const errors = [];
  if (child.status !== 0)
    errors.push(`child exited with ${child.status ?? "no status"}`);
  if (child.error) errors.push(`child process error: ${child.error.message}`);
  if (!parsed.complete)
    errors.push("missing successful model-check completion");
  if (parsed.incomplete)
    errors.push("output reports skipped or incomplete coverage");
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
    output,
    parsed,
    errors,
  };
}

export function loadManifest() {
  return JSON.parse(readFileSync(MANIFEST_PATH, "utf8"));
}

export function runFormalGate({ manifest = loadManifest(), reportPath } = {}) {
  const startedAt = new Date().toISOString();
  const models = [];
  const tlaTsModels = [];
  let hasErrors = false;

  console.log(
    `Formal verification gate (${manifest.models.length} TLC models, ${manifest.tlaTs.models.length} TLA-ts models)`,
  );
  console.log(
    `Trace policy: ${manifest.checker.tracePolicy}. Seed: ${manifest.checker.seed}.`,
  );
  console.log(
    `TLA-ts: ${manifest.tlaTs.package}@${manifest.tlaTs.version} seed=${manifest.tlaTs.seed}.`,
  );

  for (const model of manifest.models) {
    const configuredModel = {
      ...model,
      expectedToolVersion: manifest.checker.version,
    };
    const execution = runModel(configuredModel);
    const errors = validateCheckResult(configuredModel, execution.result);
    if (errors.length > 0) hasErrors = true;
    const record = {
      id: model.id,
      skill: model.skill,
      command: execution.command,
      tool: execution.result.tool,
      seed: manifest.checker.seed,
      states: execution.result.states,
      expectedChecks: model.expectedChecks,
      passedChecks: execution.result.passed,
      coverage: errors.length === 0 ? "complete" : "incomplete",
      errors,
      exitCode: execution.result.exitCode,
    };
    models.push(record);
    if (errors.length === 0) {
      console.log(
        `PASS ${model.id} ${execution.result.tool.name}@${execution.result.tool.version} seed=${manifest.checker.seed} states=${execution.result.states.distinct} distinct/${execution.result.states.generated} generated coverage=${record.coverage}`,
      );
    } else {
      console.error(`FAIL ${model.id}`);
      for (const error of errors) console.error(`  ${error}`);
      if (execution.output.trim()) console.error(execution.output.trim());
    }
  }

  for (const model of manifest.tlaTs.models) {
    const execution = runTlaTsModel(model, manifest);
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

  const report = {
    schemaVersion: manifest.schemaVersion,
    startedAt,
    checker: manifest.checker,
    tlaTs: manifest.tlaTs,
    models,
    tlaTsModels,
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

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    const { ok } = runFormalGate({
      reportPath: parseReportPath(process.argv.slice(2)),
    });
    process.exitCode = ok ? 0 : 1;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
