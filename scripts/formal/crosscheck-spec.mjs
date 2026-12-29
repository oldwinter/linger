// Inspired by githubnext/pdd-kit (MIT)
import fs from "node:fs";
import path from "node:path";

import { parseTlcConfig } from "./tlc-rules.mjs";

const TLA_IDENTIFIER_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SAFE_ID_PATTERN = /^[A-Za-z0-9_.-]+$/;
const MAX_RENDER_DEPTH = 32;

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
  const normalized = String(jsonlText ?? "").replace(/\r\n?/g, "\n");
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
