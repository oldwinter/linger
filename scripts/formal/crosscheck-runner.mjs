// Inspired by githubnext/pdd-kit (MIT)
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  buildTraceConfig,
  classifyCrosscheckOutcome,
  parseJsonlTrace,
  renderTlaValue,
  renderTraceDataModule,
  validateCrosscheckManifest,
} from "./crosscheck-spec.mjs";
import { spawnFormalProcess } from "./process-spawn.mjs";
import { normalizeLineEndings } from "./tlc-mutations.mjs";
import { classifyTlcOutcome, parseTlcConfig } from "./tlc-rules.mjs";
import {
  TLC_VERSION,
  ensureTlcJar,
  resolveJavaBinary,
  runTlcProcess,
} from "./tlc-runner.mjs";

export {
  buildTraceConfig,
  classifyCrosscheckOutcome,
  parseJsonlTrace,
  renderTlaValue,
  renderTraceDataModule,
  validateCrosscheckManifest,
};

const ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const DEFAULT_TRACE_TIMEOUT_MS = 120_000;
const DEFAULT_RECORDER_TIMEOUT_MS = 120_000;

export function spawnRecorder(command, options = {}) {
  return spawnFormalProcess(command, {
    cwd: options.cwd,
    env: options.env,
    timeoutMs: options.timeoutMs,
    platform: options.platform,
    execPath: options.execPath,
    statSync: options.statSync,
    existsSync: options.existsSync,
    spawnImpl: options.spawnImpl,
    killProcessImpl: options.killProcessImpl,
  });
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

/**
 * Builds a collision-free relative workspace path partitioned by job kind
 * (`traces/t0001_<slug>`, `probes/p0001_<slug>`, `probe_prefixes/pp0001_<slug>`),
 * preventing any real trace filename from colliding with a negative probe or
 * its untampered prefix check.
 */
export function buildCrosscheckRunId(kind, index, label) {
  if (kind !== "real" && kind !== "negative" && kind !== "negative_prefix") {
    throw new Error(`Invalid crosscheck job kind: ${String(kind)}`);
  }
  if (!Number.isSafeInteger(index) || index < 1) {
    throw new Error(`Invalid crosscheck job index: ${String(index)}`);
  }
  const cleaned = String(label)
    .replace(/\.jsonl$/i, "")
    .replace(/[^A-Za-z0-9_-]+/g, "_")
    .slice(0, 64);
  const bucket =
    kind === "real"
      ? "traces"
      : kind === "negative"
        ? "probes"
        : "probe_prefixes";
  const prefix = kind === "real" ? "t" : kind === "negative" ? "p" : "pp";
  const fallback =
    kind === "real" ? "trace" : kind === "negative" ? "probe" : "probe_prefix";
  return path.join(
    bucket,
    `${prefix}${String(index).padStart(4, "0")}_${cleaned || fallback}`,
  );
}

/**
 * Evaluates distinct and required Next-action coverage across agreeing real
 * traces. Fails closed when requiredActions or minDistinctActionsCovered is
 * configured and unsatisfied.
 */
export function evaluateTraceActionCoverage(
  agreeingTraces,
  { requiredActions = [], minDistinctActionsCovered } = {},
) {
  const observedSet = new Set();
  for (const trace of agreeingTraces ?? []) {
    for (const step of trace.steps ?? []) {
      if (typeof step?.action === "string" && step.action.trim()) {
        observedSet.add(step.action);
      }
    }
  }
  const observedActions = [...observedSet].sort((a, b) => a.localeCompare(b));
  const requiredList = Array.isArray(requiredActions) ? requiredActions : [];
  const missingRequired = requiredList.filter(
    (action) => !observedSet.has(action),
  );
  const minDistinctRequired = Number.isSafeInteger(minDistinctActionsCovered)
    ? minDistinctActionsCovered
    : null;
  const meetsMinDistinct =
    minDistinctRequired === null ||
    observedActions.length >= minDistinctRequired;
  return {
    distinctCovered: observedActions.length,
    observedActions,
    requiredTotal: requiredList.length,
    missingRequired,
    minDistinctRequired,
    ok: missingRequired.length === 0 && meetsMinDistinct,
  };
}

/**
 * Builds the combined real-trace, negative-probe, and untampered-prefix job
 * list and fails closed if any two jobs would share the same normalized
 * workspace path or if any negative probe lacks a valid strict untampered
 * prefix (skipping or substituting a non-matching prefix is forbidden).
 */
export function buildCrosscheckJobPlan(realTraces, negativeProbes) {
  const prefixJobs = [];
  for (const [idx, probe] of negativeProbes.entries()) {
    const probeLabel = probe?.id ?? `negativeProbes[${idx}]`;
    if (probe.skipPrefixCheck !== undefined) {
      throw new Error(
        `Negative probe "${probeLabel}" sets forbidden skipPrefixCheck`,
      );
    }
    if (!Array.isArray(probe.steps) || probe.steps.length < 2) {
      throw new Error(
        `Negative probe "${probeLabel}" must have at least 2 steps to verify an untampered prefix`,
      );
    }
    let prefixSteps;
    if (probe.untamperedPrefixSteps !== undefined) {
      if (
        !Array.isArray(probe.untamperedPrefixSteps) ||
        probe.untamperedPrefixSteps.length === 0 ||
        probe.untamperedPrefixSteps.length >= probe.steps.length
      ) {
        throw new Error(
          `Negative probe "${probeLabel}" has invalid untamperedPrefixSteps length`,
        );
      }
      for (const [stepIdx, step] of probe.untamperedPrefixSteps.entries()) {
        if (renderTlaValue(step) !== renderTlaValue(probe.steps[stepIdx])) {
          throw new Error(
            `Negative probe "${probeLabel}" untamperedPrefixSteps[${stepIdx}] does not match steps[${stepIdx}]`,
          );
        }
      }
      prefixSteps = probe.untamperedPrefixSteps;
    } else {
      prefixSteps = probe.steps.slice(0, -1);
    }
    prefixJobs.push({
      kind: "negative_prefix",
      name: probe.id,
      description: `untampered prefix of ${probe.id}`,
      runId: buildCrosscheckRunId("negative_prefix", idx + 1, probe.id),
      steps: prefixSteps,
    });
  }

  const jobs = [
    ...realTraces.map((trace, idx) => ({
      kind: "real",
      name: trace.name,
      runId: buildCrosscheckRunId("real", idx + 1, trace.name),
      steps: trace.steps,
    })),
    ...negativeProbes.map((probe, idx) => ({
      kind: "negative",
      name: probe.id,
      description: probe.description,
      runId: buildCrosscheckRunId("negative", idx + 1, probe.id),
      steps: probe.steps,
    })),
    ...prefixJobs,
  ];

  const seenRunDirs = new Set();
  for (const job of jobs) {
    const normalized = path.normalize(job.runId);
    if (seenRunDirs.has(normalized)) {
      throw new Error(
        `Duplicate crosscheck workspace path "${normalized}" for ${job.kind}:${job.name}`,
      );
    }
    seenRunDirs.add(normalized);
  }
  return jobs;
}

async function replaySingleTrace({
  javaBin,
  jarPath,
  traceModule,
  traceSpecText,
  modelFiles,
  steps,
  cfgContent,
  parsedConfig,
  unfinishedInvariant,
  parentWorkDir,
  runId,
  traceName,
  timeoutMs,
}) {
  const started = Date.now();
  const runDir = path.join(parentWorkDir, runId);
  fs.mkdirSync(runDir, { recursive: true });

  for (const modelFile of modelFiles) {
    fs.writeFileSync(
      path.join(runDir, modelFile.fileName),
      normalizeLineEndings(modelFile.content),
    );
  }
  fs.writeFileSync(
    path.join(runDir, `${traceModule}.tla`),
    normalizeLineEndings(traceSpecText),
  );
  fs.writeFileSync(
    path.join(runDir, "TraceData.tla"),
    renderTraceDataModule(steps),
  );

  const run = await runTlcProcess({
    javaBin,
    jarPath,
    workDir: runDir,
    moduleName: traceModule,
    cfgContent,
    runName: "trace",
    coverage: false,
    timeoutMs,
  });

  const tlcOutcome = classifyTlcOutcome({
    stdout: run.stdout,
    stderr: run.stderr,
    exitCode: run.exitCode,
    timedOut: run.timedOut,
    parsedConfig,
    noWarning: false,
  });

  const classified = classifyCrosscheckOutcome(tlcOutcome, {
    unfinishedInvariant,
  });

  return {
    name: traceName,
    stepCount: steps.length,
    verdict: classified.verdict,
    reason: classified.reason,
    states: classified.states,
    tlcVerdict: tlcOutcome.verdict,
    violatedChecks: tlcOutcome.violatedChecks,
    durationMs: Date.now() - started,
    output: `${run.stdout}${run.stderr}`,
  };
}

/**
 * Loads and validates a crosscheck manifest, records traces (if `tracesDir` is
 * not provided), replays all real-code traces and built-in anti-vacuity
 * negative probes through TLC v1.7.4 in isolated temp directories, and returns
 * a structured fail-closed result.
 */
export async function runCrosscheckSuite({
  manifestPath,
  tracesDir,
  concurrency,
  timeoutMs = DEFAULT_TRACE_TIMEOUT_MS,
  recorderTimeoutMs = DEFAULT_RECORDER_TIMEOUT_MS,
} = {}) {
  const suiteStarted = Date.now();
  const resolvedManifestPath = path.resolve(manifestPath);
  const manifestDir = path.dirname(resolvedManifestPath);
  const manifest = JSON.parse(fs.readFileSync(resolvedManifestPath, "utf8"));
  const validationErrors = validateCrosscheckManifest(manifest, manifestDir);
  if (validationErrors.length > 0) {
    throw new Error(
      `Invalid crosscheck manifest (${resolvedManifestPath}):\n  ${validationErrors.join("\n  ")}`,
    );
  }

  const unfinishedInvariant = manifest.unfinishedInvariant ?? "TraceUnfinished";
  const cfgContent = buildTraceConfig({
    constants: manifest.constants ?? {},
    unfinishedInvariant,
  });
  const parsedConfig = parseTlcConfig(cfgContent);

  const traceSpecText = fs.readFileSync(
    path.resolve(manifestDir, manifest.traceSpecFile),
    "utf8",
  );
  const modelFiles = manifest.modelSpecFiles.map((relPath) => {
    const absPath = path.resolve(manifestDir, relPath);
    return {
      fileName: path.basename(absPath),
      content: fs.readFileSync(absPath, "utf8"),
    };
  });

  const workDir = fs.mkdtempSync(
    path.join(os.tmpdir(), `linger-crosscheck-${manifest.modelId}-`),
  );
  let generatedTracesDir;
  let recorderDurationMs = 0;

  try {
    let effectiveTracesDir = tracesDir ? path.resolve(tracesDir) : undefined;
    if (!effectiveTracesDir) {
      generatedTracesDir = path.join(workDir, "recorded-traces");
      fs.mkdirSync(generatedTracesDir, { recursive: true });
      const recStarted = Date.now();
      const recorderCwd = manifest.recorder.cwd
        ? path.resolve(ROOT, manifest.recorder.cwd)
        : ROOT;
      const rec = await spawnRecorder(manifest.recorder.command, {
        cwd: recorderCwd,
        env: {
          ...process.env,
          [manifest.recorder.envVar]: generatedTracesDir,
        },
        timeoutMs: recorderTimeoutMs,
      });
      recorderDurationMs = Date.now() - recStarted;
      if (rec.timedOut || rec.error || rec.exitCode !== 0) {
        const detail = rec.timedOut
          ? "recorder timed out"
          : rec.error
            ? `recorder spawn error: ${rec.error}`
            : `recorder exited with ${rec.exitCode ?? "no status"}`;
        throw new Error(
          `Trace recorder failed for ${manifest.modelId} (${detail}):\n${rec.output.trim()}`,
        );
      }
      effectiveTracesDir = generatedTracesDir;
    }

    if (!fs.existsSync(effectiveTracesDir)) {
      throw new Error(`Traces directory does not exist: ${effectiveTracesDir}`);
    }

    const traceFileNames = fs
      .readdirSync(effectiveTracesDir)
      .filter((entry) => entry.endsWith(".jsonl"))
      .sort((a, b) => a.localeCompare(b));

    if (traceFileNames.length === 0) {
      throw new Error(
        `No .jsonl trace files found for ${manifest.modelId} in ${effectiveTracesDir}`,
      );
    }
    if (traceFileNames.length < manifest.minTraces) {
      throw new Error(
        `Insufficient traces for ${manifest.modelId}: found ${traceFileNames.length}, required minTraces=${manifest.minTraces}`,
      );
    }

    const realTraces = traceFileNames.map((fileName) => {
      const fullPath = path.join(effectiveTracesDir, fileName);
      const text = fs.readFileSync(fullPath, "utf8");
      const steps = parseJsonlTrace(text, fileName);
      return { name: fileName, steps };
    });

    const jarPath = await ensureTlcJar();
    const javaBin = resolveJavaBinary();
    const resolvedConcurrency =
      concurrency ?? Math.min(4, os.availableParallelism());

    const jobs = buildCrosscheckJobPlan(realTraces, manifest.negativeProbes);

    const replayStarted = Date.now();
    const jobResults = await mapWithConcurrency(
      jobs,
      resolvedConcurrency,
      async (job) => {
        const result = await replaySingleTrace({
          javaBin,
          jarPath,
          traceModule: manifest.traceModule,
          traceSpecText,
          modelFiles,
          steps: job.steps,
          cfgContent,
          parsedConfig,
          unfinishedInvariant,
          parentWorkDir: workDir,
          runId: job.runId,
          traceName: job.name,
          timeoutMs,
        });
        return { kind: job.kind, description: job.description, ...result };
      },
    );
    const replayDurationMs = Date.now() - replayStarted;

    const realResults = jobResults.filter((item) => item.kind === "real");
    const negativeResults = jobResults.filter(
      (item) => item.kind === "negative",
    );
    const prefixResults = jobResults.filter(
      (item) => item.kind === "negative_prefix",
    );

    const agrees = realResults.filter((r) => r.verdict === "AGREES").length;
    const disagrees = realResults.filter(
      (r) => r.verdict === "DISAGREES",
    ).length;
    const errors = realResults.filter((r) => r.verdict === "ERROR").length;

    const negativeRejected = negativeResults.filter(
      (r) => r.verdict === "DISAGREES",
    ).length;
    const negativeVacuous = negativeResults.filter(
      (r) => r.verdict === "AGREES",
    ).length;
    const negativeErrors = negativeResults.filter(
      (r) => r.verdict === "ERROR",
    ).length;

    const prefixAgreed = prefixResults.filter(
      (r) => r.verdict === "AGREES",
    ).length;
    const prefixDisagreed = prefixResults.filter(
      (r) => r.verdict === "DISAGREES",
    ).length;
    const prefixErrors = prefixResults.filter(
      (r) => r.verdict === "ERROR",
    ).length;

    const agreeingTraceNames = new Set(
      realResults.filter((r) => r.verdict === "AGREES").map((r) => r.name),
    );
    const actionCoverage = evaluateTraceActionCoverage(
      realTraces.filter((trace) => agreeingTraceNames.has(trace.name)),
      {
        requiredActions: manifest.requiredActions,
        minDistinctActionsCovered: manifest.minDistinctActionsCovered,
      },
    );

    const failureReasons = [];
    for (const r of realResults) {
      if (r.verdict !== "AGREES") {
        failureReasons.push(
          `trace ${r.name}: expected AGREES, got ${r.verdict} (${r.reason})`,
        );
      }
    }
    for (const r of negativeResults) {
      if (r.verdict !== "DISAGREES") {
        failureReasons.push(
          `negative-probe ${r.name}: expected DISAGREES, got ${r.verdict} (${r.reason})`,
        );
      }
    }
    for (const r of prefixResults) {
      if (r.verdict !== "AGREES") {
        failureReasons.push(
          `negative-probe-prefix ${r.name}: expected AGREES on untampered prefix, got ${r.verdict} (${r.reason})`,
        );
      }
    }
    if (prefixResults.length !== negativeResults.length) {
      failureReasons.push(
        `negative-probe-prefix count mismatch: verified ${prefixResults.length}, expected ${negativeResults.length}`,
      );
    }
    if (actionCoverage.missingRequired.length > 0) {
      failureReasons.push(
        `missing required crosscheck actions: ${actionCoverage.missingRequired.join(", ")}`,
      );
    }
    if (
      actionCoverage.minDistinctRequired !== null &&
      actionCoverage.distinctCovered < actionCoverage.minDistinctRequired
    ) {
      failureReasons.push(
        `insufficient distinct crosscheck actions: covered ${actionCoverage.distinctCovered}, required >= ${actionCoverage.minDistinctRequired}`,
      );
    }

    const hasHardError =
      errors > 0 ||
      negativeErrors > 0 ||
      prefixErrors > 0 ||
      prefixResults.length !== negativeResults.length;
    const hasDisagreement =
      disagrees > 0 ||
      negativeVacuous > 0 ||
      prefixDisagreed > 0 ||
      !actionCoverage.ok;
    const exitCode = hasHardError ? 2 : hasDisagreement ? 1 : 0;

    const stripOutput = (item) => ({
      kind: item.kind,
      ...(item.description !== undefined
        ? { description: item.description }
        : {}),
      name: item.name,
      stepCount: item.stepCount,
      verdict: item.verdict,
      reason: item.reason,
      states: item.states,
      tlcVerdict: item.tlcVerdict,
      violatedChecks: item.violatedChecks,
      durationMs: item.durationMs,
    });

    return {
      ok: exitCode === 0,
      exitCode,
      modelId: manifest.modelId,
      traceModule: manifest.traceModule,
      tool: { name: "TLC", version: TLC_VERSION },
      concurrency: resolvedConcurrency,
      minTraces: manifest.minTraces,
      totalTraces: realResults.length,
      agrees,
      disagrees,
      errors,
      negativeProbes: {
        total: negativeResults.length,
        rejected: negativeRejected,
        vacuous: negativeVacuous,
        errors: negativeErrors,
        results: negativeResults.map(stripOutput),
      },
      negativeProbePrefixes: {
        total: prefixResults.length,
        agreed: prefixAgreed,
        disagreed: prefixDisagreed,
        errors: prefixErrors,
        results: prefixResults.map(stripOutput),
      },
      actionCoverage: {
        distinctCovered: actionCoverage.distinctCovered,
        requiredTotal: actionCoverage.requiredTotal,
        missingRequired: actionCoverage.missingRequired,
        minDistinctRequired: actionCoverage.minDistinctRequired,
        ok: actionCoverage.ok,
      },
      durationMs: Date.now() - suiteStarted,
      recorderDurationMs,
      replayDurationMs,
      traceResults: realResults.map(stripOutput),
      failedOutputs: jobResults
        .filter(
          (r) =>
            (r.kind === "real" && r.verdict !== "AGREES") ||
            (r.kind === "negative" && r.verdict !== "DISAGREES") ||
            (r.kind === "negative_prefix" && r.verdict !== "AGREES"),
        )
        .map((r) => ({
          kind: r.kind,
          name: r.name,
          verdict: r.verdict,
          reason: r.reason,
          output: r.output.trim(),
        })),
      failureReasons,
    };
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

function parseCrosscheckCliArgs(argv) {
  let tracesDir;
  let concurrency;
  const tracesIdx = argv.indexOf("--traces-dir");
  if (tracesIdx !== -1) {
    tracesDir = argv[tracesIdx + 1];
    if (!tracesDir || tracesDir.startsWith("-")) {
      throw new Error("--traces-dir requires a directory path");
    }
  }
  const concIdx = argv.indexOf("--concurrency");
  if (concIdx !== -1) {
    const raw = argv[concIdx + 1];
    const parsed = Number(raw);
    if (!Number.isSafeInteger(parsed) || parsed < 1) {
      throw new Error("--concurrency requires a positive integer");
    }
    concurrency = parsed;
  }
  return { tracesDir, concurrency };
}

/**
 * Thin skill CLI wrapper invoked by `.agents/skills/<model>/crosscheck/replay.mjs`.
 */
export async function runCrosscheckSkillCli({
  manifestPath,
  argv = process.argv.slice(2),
}) {
  const { tracesDir, concurrency } = parseCrosscheckCliArgs(argv);
  const summary = await runCrosscheckSuite({
    manifestPath,
    tracesDir,
    concurrency,
  });

  console.log(
    `${summary.modelId} crosscheck (${summary.tool.name} v${summary.tool.version}, ${summary.totalTraces} real trace(s), ${summary.negativeProbes.total} negative probe(s), concurrency=${summary.concurrency})`,
  );
  console.log(
    `Real traces: ${summary.agrees}/${summary.totalTraces} AGREES (${summary.disagrees} DISAGREES, ${summary.errors} ERROR).`,
  );
  console.log(
    `Negative probes: ${summary.negativeProbes.rejected}/${summary.negativeProbes.total} DISAGREES (${summary.negativeProbes.vacuous} vacuous AGREES, ${summary.negativeProbes.errors} ERROR).`,
  );
  if (summary.negativeProbePrefixes.total > 0) {
    console.log(
      `Untampered prefixes: ${summary.negativeProbePrefixes.agreed}/${summary.negativeProbePrefixes.total} AGREES (${summary.negativeProbePrefixes.disagreed} DISAGREES, ${summary.negativeProbePrefixes.errors} ERROR).`,
    );
  }
  if (summary.actionCoverage.requiredTotal > 0) {
    console.log(
      `Action coverage: ${summary.actionCoverage.distinctCovered} distinct (${summary.actionCoverage.requiredTotal - summary.actionCoverage.missingRequired.length}/${summary.actionCoverage.requiredTotal} required).`,
    );
  }
  console.log(
    `Timing: total=${summary.durationMs}ms (recorder=${summary.recorderDurationMs}ms, replay=${summary.replayDurationMs}ms).`,
  );

  for (const failed of summary.failedOutputs) {
    console.error(
      `FAIL ${failed.kind}:${failed.name} verdict=${failed.verdict} (${failed.reason})`,
    );
    if (failed.output) {
      console.error(failed.output);
    }
  }
  for (const reason of summary.failureReasons) {
    if (
      reason.startsWith("missing required crosscheck actions:") ||
      reason.startsWith("insufficient distinct crosscheck actions:")
    ) {
      console.error(`FAIL coverage: ${reason}`);
    }
  }

  const verdictLabel =
    summary.exitCode === 0
      ? "PASS"
      : summary.exitCode === 1
        ? "DISAGREES"
        : "ERROR";
  console.log(`Verdict: ${verdictLabel}`);

  const compactReport = {
    modelId: summary.modelId,
    traceModule: summary.traceModule,
    tool: summary.tool,
    minTraces: summary.minTraces,
    totalTraces: summary.totalTraces,
    agrees: summary.agrees,
    disagrees: summary.disagrees,
    errors: summary.errors,
    negativeProbes: {
      total: summary.negativeProbes.total,
      rejected: summary.negativeProbes.rejected,
      vacuous: summary.negativeProbes.vacuous,
      errors: summary.negativeProbes.errors,
    },
    negativeProbePrefixes: {
      total: summary.negativeProbePrefixes.total,
      agreed: summary.negativeProbePrefixes.agreed,
      disagreed: summary.negativeProbePrefixes.disagreed,
      errors: summary.negativeProbePrefixes.errors,
    },
    actionCoverage: summary.actionCoverage,
    durationMs: summary.durationMs,
    recorderDurationMs: summary.recorderDurationMs,
    replayDurationMs: summary.replayDurationMs,
    verdict: verdictLabel,
    failureReasons: summary.failureReasons,
  };
  console.log(`CROSSCHECK_REPORT ${JSON.stringify(compactReport)}`);
  return summary.exitCode;
}
