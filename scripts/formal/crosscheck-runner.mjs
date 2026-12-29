// Inspired by githubnext/pdd-kit (MIT)
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { classifyTlcOutcome, parseTlcConfig } from "./tlc-rules.mjs";
import {
  TLC_VERSION,
  ensureTlcJar,
  resolveJavaBinary,
  runTlcProcess,
} from "./tlc-runner.mjs";

const ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const TLA_IDENTIFIER_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SAFE_ID_PATTERN = /^[A-Za-z0-9_.-]+$/;
const MAX_RENDER_DEPTH = 32;
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;
const DEFAULT_TRACE_TIMEOUT_MS = 120_000;
const DEFAULT_RECORDER_TIMEOUT_MS = 120_000;

function isPlainObject(value) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function escapeTlaString(value) {
  let out = '"';
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i];
    const code = value.charCodeAt(i);
    if (ch === "\\") {
      out += "\\\\";
    } else if (ch === '"') {
      out += '\\"';
    } else if (ch === "\n") {
      out += "\\n";
    } else if (ch === "\r") {
      out += "\\r";
    } else if (ch === "\t") {
      out += "\\t";
    } else if (code < 0x20 || code === 0x7f) {
      throw new Error(
        `Unsupported control character 0x${code.toString(16)} in TLA+ string literal`,
      );
    } else {
      out += ch;
    }
  }
  out += '"';
  return out;
}

/**
 * Safely renders a JS value (boolean, safe integer, string, Array -> sequence,
 * Set or `{$set: [...]}` -> set, non-empty plain object -> record) into a
 * valid TLA+ literal. Fails closed on `undefined`, `null`, `NaN`, `Infinity`,
 * non-integers, empty records, invalid record keys, or cyclic references.
 */
export function renderTlaValue(jsVal, seen = new WeakSet(), depth = 0) {
  if (depth > MAX_RENDER_DEPTH) {
    throw new Error(
      `Maximum TLA+ value nesting depth (${MAX_RENDER_DEPTH}) exceeded`,
    );
  }
  if (jsVal === undefined) {
    throw new Error("Cannot render undefined as a TLA+ value");
  }
  if (jsVal === null) {
    throw new Error("Cannot render null as a TLA+ value");
  }
  if (typeof jsVal === "boolean") {
    return jsVal ? "TRUE" : "FALSE";
  }
  if (typeof jsVal === "number") {
    if (!Number.isFinite(jsVal)) {
      throw new Error(
        `Cannot render non-finite number (${String(jsVal)}) as TLA+`,
      );
    }
    if (!Number.isSafeInteger(jsVal)) {
      throw new Error(
        `Cannot render non-integer or unsafe number (${String(jsVal)}) as TLA+ integer`,
      );
    }
    return String(jsVal);
  }
  if (typeof jsVal === "string") {
    return escapeTlaString(jsVal);
  }
  if (jsVal instanceof Set) {
    if (seen.has(jsVal)) {
      throw new Error("Circular reference in TLA+ Set value");
    }
    seen.add(jsVal);
    try {
      const items = [...jsVal].map((item) =>
        renderTlaValue(item, seen, depth + 1),
      );
      return `{${items.join(", ")}}`;
    } finally {
      seen.delete(jsVal);
    }
  }
  if (Array.isArray(jsVal)) {
    if (seen.has(jsVal)) {
      throw new Error("Circular reference in TLA+ sequence value");
    }
    seen.add(jsVal);
    try {
      const items = jsVal.map((item) => renderTlaValue(item, seen, depth + 1));
      return `<<${items.join(", ")}>>`;
    } finally {
      seen.delete(jsVal);
    }
  }
  if (isPlainObject(jsVal)) {
    if (seen.has(jsVal)) {
      throw new Error("Circular reference in TLA+ record value");
    }
    const keys = Object.keys(jsVal);
    if (keys.length === 0) {
      throw new Error(
        "Cannot render empty object {} as a TLA+ record (TLA+ has no empty record syntax)",
      );
    }
    seen.add(jsVal);
    try {
      if (keys.length === 1 && keys[0] === "$set") {
        if (!Array.isArray(jsVal.$set)) {
          throw new Error("TLA+ $set wrapper must contain an array");
        }
        const items = jsVal.$set.map((item) =>
          renderTlaValue(item, seen, depth + 1),
        );
        return `{${items.join(", ")}}`;
      }
      const fields = keys.map((key) => {
        if (!TLA_IDENTIFIER_PATTERN.test(key)) {
          throw new Error(`Invalid TLA+ record field identifier "${key}"`);
        }
        const rendered = renderTlaValue(jsVal[key], seen, depth + 1);
        return `${key} |-> ${rendered}`;
      });
      return `[${fields.join(", ")}]`;
    } finally {
      seen.delete(jsVal);
    }
  }
  throw new Error(
    `Unsupported value type "${typeof jsVal}" for TLA+ rendering`,
  );
}

/**
 * Fail-closed verdict inversion for TLA+ trace replay (pdd-kit pattern):
 * - COUNTEREXAMPLE violating strictly `unfinishedInvariant` -> AGREES
 * - PASS with complete exploration (`leftOnQueue === 0`, `distinctStates >= 1`) -> DISAGREES
 * - UNCHECKED, ERROR, or COUNTEREXAMPLE violating a different check -> ERROR
 */
export function classifyCrosscheckOutcome(
  tlcOutcome,
  { unfinishedInvariant = "TraceUnfinished" } = {},
) {
  if (!tlcOutcome || typeof tlcOutcome !== "object") {
    return {
      verdict: "ERROR",
      reason: "missing-tlc-outcome",
      states: null,
    };
  }

  const states =
    tlcOutcome.distinctStates !== null &&
    tlcOutcome.distinctStates !== undefined &&
    tlcOutcome.generatedStates !== null &&
    tlcOutcome.generatedStates !== undefined
      ? {
          distinct: tlcOutcome.distinctStates,
          generated: tlcOutcome.generatedStates,
          left: tlcOutcome.leftOnQueue ?? null,
        }
      : null;

  if (tlcOutcome.verdict === "COUNTEREXAMPLE") {
    const violated = Array.isArray(tlcOutcome.violatedChecks)
      ? tlcOutcome.violatedChecks
      : [];
    if (violated.length === 1 && violated[0] === unfinishedInvariant) {
      return {
        verdict: "AGREES",
        reason: "trace-replayed",
        states,
      };
    }
    return {
      verdict: "ERROR",
      reason: `unexpected-violation: ${violated.length > 0 ? violated.join(", ") : "none"}`,
      states,
    };
  }

  if (tlcOutcome.verdict === "PASS") {
    if (
      tlcOutcome.leftOnQueue === 0 &&
      typeof tlcOutcome.distinctStates === "number" &&
      tlcOutcome.distinctStates >= 1
    ) {
      return {
        verdict: "DISAGREES",
        reason: "trace-rejected-by-model",
        states,
      };
    }
    return {
      verdict: "ERROR",
      reason: "incomplete-pass-state-counts",
      states,
    };
  }

  if (tlcOutcome.verdict === "UNCHECKED") {
    const reasons = Array.isArray(tlcOutcome.uncheckedReasons)
      ? tlcOutcome.uncheckedReasons.join(", ")
      : "";
    return {
      verdict: "ERROR",
      reason: `tlc-unchecked: ${reasons || "unknown"}`,
      states,
    };
  }

  const errors = Array.isArray(tlcOutcome.errorLines)
    ? tlcOutcome.errorLines.join("; ")
    : "";
  return {
    verdict: "ERROR",
    reason: `tlc-error: ${errors || `exit ${tlcOutcome.exitCode ?? "unknown"}`}`,
    states,
  };
}

/**
 * Parses a JSONL trace file into an array of step objects.
 * Fails closed on empty files, blank interior lines, invalid JSON, non-object
 * steps, or steps lacking a non-empty string `action`.
 */
export function parseJsonlTrace(jsonlText, sourceLabel = "trace.jsonl") {
  const normalized = String(jsonlText ?? "").replace(/\r\n/g, "\n");
  const trimmedEnd = normalized.endsWith("\n")
    ? normalized.slice(0, -1)
    : normalized;
  if (!trimmedEnd.trim()) {
    throw new Error(`Trace "${sourceLabel}" is empty (expected >= 1 step)`);
  }
  const lines = trimmedEnd.split("\n");
  const steps = [];
  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    if (!line.trim()) {
      throw new Error(
        `Trace "${sourceLabel}" has blank line at line ${idx + 1}`,
      );
    }
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new Error(
        `Trace "${sourceLabel}" line ${idx + 1} is invalid JSON: ${msg}`,
        { cause: error },
      );
    }
    if (!isPlainObject(parsed)) {
      throw new Error(
        `Trace "${sourceLabel}" line ${idx + 1} must be a JSON object`,
      );
    }
    if (typeof parsed.action !== "string" || !parsed.action.trim()) {
      throw new Error(
        `Trace "${sourceLabel}" line ${idx + 1} requires a non-empty string "action"`,
      );
    }
    steps.push(parsed);
  }
  return steps;
}

/**
 * Generates a standalone TLA+ data module defining `Trace == << ... >>`.
 */
export function renderTraceDataModule(
  steps,
  { moduleName = "TraceData", operatorName = "Trace" } = {},
) {
  if (!TLA_IDENTIFIER_PATTERN.test(moduleName)) {
    throw new Error(`Invalid TLA+ trace data module name "${moduleName}"`);
  }
  if (!TLA_IDENTIFIER_PATTERN.test(operatorName)) {
    throw new Error(`Invalid TLA+ trace operator name "${operatorName}"`);
  }
  if (!Array.isArray(steps) || steps.length === 0) {
    throw new Error("Trace must contain at least one step");
  }
  const renderedSteps = steps.map((step, idx) => {
    if (!isPlainObject(step)) {
      throw new Error(`Trace step[${idx}] must be a plain object`);
    }
    return `  ${renderTlaValue(step)}`;
  });
  return [
    `---- MODULE ${moduleName} ----`,
    "EXTENDS Sequences, Integers",
    "",
    `${operatorName} == <<`,
    renderedSteps.join(",\n"),
    ">>",
    "====",
    "",
  ].join("\n");
}

/**
 * Builds the temporary TLC config for trace replay with `CHECK_DEADLOCK FALSE`
 * and `INVARIANT TraceUnfinished`.
 */
export function buildTraceConfig({
  constants = {},
  init = "TraceInit",
  next = "TraceNext",
  unfinishedInvariant = "TraceUnfinished",
} = {}) {
  const lines = [`INIT ${init}`, `NEXT ${next}`];
  const entries = Object.entries(constants ?? {});
  for (const [name, value] of entries) {
    if (!TLA_IDENTIFIER_PATTERN.test(name)) {
      throw new Error(`Invalid TLA+ constant identifier "${name}"`);
    }
    lines.push(`CONSTANT ${name} = ${renderTlaValue(value)}`);
  }
  lines.push(`INVARIANT ${unfinishedInvariant}`);
  lines.push("CHECK_DEADLOCK FALSE");
  const cfg = `${lines.join("\n")}\n`;
  // Validate with the strict parser so malformed configs fail immediately.
  parseTlcConfig(cfg);
  return cfg;
}

/**
 * Validates a `.agents/skills/<model>/crosscheck/manifest.json` object.
 * Returns an array of validation error strings (empty when valid).
 */
export function validateCrosscheckManifest(manifest, manifestDir) {
  const errors = [];
  if (!isPlainObject(manifest)) {
    return ["crosscheck manifest must be a JSON object"];
  }
  if (manifest.schemaVersion !== 1) {
    errors.push(
      `unsupported crosscheck schemaVersion: ${String(manifest.schemaVersion)}`,
    );
  }
  if (typeof manifest.modelId !== "string" || !manifest.modelId.trim()) {
    errors.push("crosscheck manifest requires a non-empty string modelId");
  }
  if (
    typeof manifest.traceModule !== "string" ||
    !TLA_IDENTIFIER_PATTERN.test(manifest.traceModule)
  ) {
    errors.push(
      `crosscheck manifest requires a valid TLA+ identifier traceModule, got ${String(manifest.traceModule)}`,
    );
  }
  if (
    typeof manifest.traceSpecFile !== "string" ||
    !manifest.traceSpecFile.trim()
  ) {
    errors.push(
      "crosscheck manifest requires a non-empty string traceSpecFile",
    );
  } else if (
    manifestDir &&
    !fs.existsSync(path.resolve(manifestDir, manifest.traceSpecFile))
  ) {
    errors.push(
      `traceSpecFile does not exist: ${path.resolve(manifestDir, manifest.traceSpecFile)}`,
    );
  }
  if (
    !Array.isArray(manifest.modelSpecFiles) ||
    manifest.modelSpecFiles.length === 0
  ) {
    errors.push(
      "crosscheck manifest requires a non-empty modelSpecFiles array",
    );
  } else {
    for (const [idx, relPath] of manifest.modelSpecFiles.entries()) {
      if (typeof relPath !== "string" || !relPath.trim()) {
        errors.push(`modelSpecFiles[${idx}] must be a non-empty string`);
      } else if (
        manifestDir &&
        !fs.existsSync(path.resolve(manifestDir, relPath))
      ) {
        errors.push(
          `modelSpecFiles[${idx}] does not exist: ${path.resolve(manifestDir, relPath)}`,
        );
      }
    }
  }
  if (
    manifest.unfinishedInvariant !== undefined &&
    (typeof manifest.unfinishedInvariant !== "string" ||
      !TLA_IDENTIFIER_PATTERN.test(manifest.unfinishedInvariant))
  ) {
    errors.push(
      `invalid unfinishedInvariant identifier: ${String(manifest.unfinishedInvariant)}`,
    );
  }
  if (!Number.isSafeInteger(manifest.minTraces) || manifest.minTraces < 1) {
    errors.push(
      `crosscheck manifest requires a positive integer minTraces, got ${String(manifest.minTraces)}`,
    );
  }
  if (manifest.requiredActions !== undefined) {
    if (
      !Array.isArray(manifest.requiredActions) ||
      manifest.requiredActions.length === 0
    ) {
      errors.push(
        "crosscheck manifest requiredActions must be a non-empty array of action names",
      );
    } else {
      const seenActions = new Set();
      for (const [idx, action] of manifest.requiredActions.entries()) {
        if (typeof action !== "string" || !action.trim()) {
          errors.push(
            `requiredActions[${idx}] must be a non-empty action name string`,
          );
        } else if (seenActions.has(action)) {
          errors.push(`duplicate requiredActions entry "${action}"`);
        } else {
          seenActions.add(action);
        }
      }
    }
  }
  if (
    manifest.minDistinctActionsCovered !== undefined &&
    (!Number.isSafeInteger(manifest.minDistinctActionsCovered) ||
      manifest.minDistinctActionsCovered < 1)
  ) {
    errors.push(
      `crosscheck manifest minDistinctActionsCovered must be a positive integer, got ${String(manifest.minDistinctActionsCovered)}`,
    );
  }
  if (manifest.constants !== undefined) {
    if (!isPlainObject(manifest.constants)) {
      errors.push("crosscheck manifest constants must be a plain object");
    } else {
      for (const [key, value] of Object.entries(manifest.constants)) {
        if (!TLA_IDENTIFIER_PATTERN.test(key)) {
          errors.push(`invalid constant identifier "${key}"`);
          continue;
        }
        try {
          renderTlaValue(value);
        } catch (error) {
          errors.push(
            `invalid constant "${key}": ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
    }
  }
  if (!isPlainObject(manifest.recorder)) {
    errors.push("crosscheck manifest requires a recorder object");
  } else {
    if (
      !Array.isArray(manifest.recorder.command) ||
      manifest.recorder.command.length === 0 ||
      manifest.recorder.command.some(
        (part) => typeof part !== "string" || !part.trim(),
      )
    ) {
      errors.push(
        "recorder.command must be a non-empty array of non-empty strings",
      );
    }
    if (
      typeof manifest.recorder.envVar !== "string" ||
      !manifest.recorder.envVar.trim()
    ) {
      errors.push("recorder.envVar must be a non-empty string");
    }
  }
  if (
    !Array.isArray(manifest.negativeProbes) ||
    manifest.negativeProbes.length === 0
  ) {
    errors.push(
      "crosscheck manifest requires a non-empty negativeProbes array for anti-vacuity verification",
    );
  } else {
    const seenProbeIds = new Set();
    for (const [idx, probe] of manifest.negativeProbes.entries()) {
      const label = probe?.id
        ? `negativeProbe "${probe.id}"`
        : `negativeProbes[${idx}]`;
      if (!isPlainObject(probe)) {
        errors.push(`${label} must be an object`);
        continue;
      }
      if (typeof probe.id !== "string" || !SAFE_ID_PATTERN.test(probe.id)) {
        errors.push(`${label} requires an id matching ${SAFE_ID_PATTERN}`);
      } else if (seenProbeIds.has(probe.id)) {
        errors.push(`duplicate negativeProbe id "${probe.id}"`);
      } else {
        seenProbeIds.add(probe.id);
      }
      if (typeof probe.description !== "string" || !probe.description.trim()) {
        errors.push(`${label} requires a non-empty description`);
      }
      if (probe.skipPrefixCheck !== undefined) {
        errors.push(
          `${label}.skipPrefixCheck is forbidden; every negative probe must verify its untampered prefix`,
        );
      }
      const renderedProbeSteps = [];
      if (!Array.isArray(probe.steps) || probe.steps.length < 2) {
        errors.push(
          `${label} requires a steps array with at least 2 steps (an untampered prefix plus tampered step)`,
        );
      } else {
        for (const [stepIdx, step] of probe.steps.entries()) {
          if (
            !isPlainObject(step) ||
            typeof step.action !== "string" ||
            !step.action.trim()
          ) {
            errors.push(
              `${label}.steps[${stepIdx}] must be an object with a non-empty string action`,
            );
          } else {
            try {
              renderedProbeSteps.push(renderTlaValue(step));
            } catch (error) {
              errors.push(
                `${label}.steps[${stepIdx}] is not TLA+-renderable: ${error instanceof Error ? error.message : String(error)}`,
              );
            }
          }
        }
      }
      if (probe.untamperedPrefixSteps !== undefined) {
        if (
          !Array.isArray(probe.untamperedPrefixSteps) ||
          probe.untamperedPrefixSteps.length === 0
        ) {
          errors.push(
            `${label}.untamperedPrefixSteps must be a non-empty array when provided`,
          );
        } else if (
          Array.isArray(probe.steps) &&
          probe.untamperedPrefixSteps.length >= probe.steps.length
        ) {
          errors.push(
            `${label}.untamperedPrefixSteps must be a strict prefix shorter than steps (${probe.untamperedPrefixSteps.length} >= ${probe.steps.length})`,
          );
        } else {
          for (const [stepIdx, step] of probe.untamperedPrefixSteps.entries()) {
            if (
              !isPlainObject(step) ||
              typeof step.action !== "string" ||
              !step.action.trim()
            ) {
              errors.push(
                `${label}.untamperedPrefixSteps[${stepIdx}] must be an object with a non-empty string action`,
              );
            } else {
              try {
                const renderedPrefixStep = renderTlaValue(step);
                if (
                  renderedProbeSteps.length === probe.steps.length &&
                  renderedPrefixStep !== renderedProbeSteps[stepIdx]
                ) {
                  errors.push(
                    `${label}.untamperedPrefixSteps[${stepIdx}] does not match steps[${stepIdx}] (substituted prefix is forbidden)`,
                  );
                }
              } catch (error) {
                errors.push(
                  `${label}.untamperedPrefixSteps[${stepIdx}] is not TLA+-renderable: ${error instanceof Error ? error.message : String(error)}`,
                );
              }
            }
          }
        }
      }
    }
  }
  return errors;
}

function appendBounded(chunks, chunk, state) {
  if (state.bytes >= MAX_OUTPUT_BYTES) return;
  const remaining = MAX_OUTPUT_BYTES - state.bytes;
  if (chunk.length <= remaining) {
    chunks.push(chunk);
    state.bytes += chunk.length;
  } else {
    chunks.push(chunk.subarray(0, remaining));
    state.bytes = MAX_OUTPUT_BYTES;
  }
}

function resolveRecorderExecutable(executable) {
  if (executable === "node") return process.execPath;
  if (executable === "pnpm" && process.platform === "win32") return "pnpm.cmd";
  return executable;
}

function spawnRecorder(command, { cwd, env, timeoutMs }) {
  const executable = resolveRecorderExecutable(command[0]);
  return new Promise((resolve) => {
    const child = spawn(executable, command.slice(1), {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const stdoutChunks = [];
    const stderrChunks = [];
    const stdoutState = { bytes: 0 };
    const stderrState = { bytes: 0 };
    let timedOut = false;
    let spawnError;

    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            child.kill("SIGKILL");
          }, timeoutMs)
        : undefined;

    child.stdout.on("data", (chunk) =>
      appendBounded(stdoutChunks, chunk, stdoutState),
    );
    child.stderr.on("data", (chunk) =>
      appendBounded(stderrChunks, chunk, stderrState),
    );
    child.on("error", (err) => {
      spawnError = err;
    });
    child.on("close", (code) => {
      if (timer) clearTimeout(timer);
      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      const stderr = Buffer.concat(stderrChunks).toString("utf8");
      resolve({
        stdout,
        stderr,
        output: `${stdout}${stderr}`,
        exitCode: code,
        timedOut,
        error: spawnError ? spawnError.message : undefined,
      });
    });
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
    fs.writeFileSync(path.join(runDir, modelFile.fileName), modelFile.content);
  }
  fs.writeFileSync(path.join(runDir, `${traceModule}.tla`), traceSpecText);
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
