// Shared zero-dependency worker-cap resolver for Vitest configs and local
// preflight tooling. Preserves CI maxWorkers verbatim while capping local
// multi-agent runs and clamping LINGER_LOCAL_MAX_WORKERS safely.

import { availableParallelism } from "node:os";
import process from "node:process";

export const DEFAULT_LOCAL_MAX_WORKERS = 2;

export function isCiEnvironment(env = process.env) {
  const raw = String(env?.CI ?? "").trim();
  return raw !== "" && !/^(?:0|false)$/i.test(raw);
}

function normalizeCpuCap(cpuCount) {
  return Number.isSafeInteger(cpuCount) && cpuCount > 0 ? cpuCount : 1;
}

/**
 * Parses a positive safe integer worker override and clamps it to `[1, maxCap]`.
 * Returns `null` for unset, non-integer, non-positive, or unsafe (> MAX_SAFE_INTEGER) values.
 */
export function parseBoundedWorkerOverride(rawValue, maxCap) {
  if (rawValue === undefined || rawValue === null) return null;
  const trimmed = String(rawValue).trim();
  if (!/^[1-9]\d*$/.test(trimmed)) return null;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 1) return null;
  const safeCap = normalizeCpuCap(maxCap);
  return Math.min(parsed, safeCap);
}

/**
 * Resolves the effective local/CI worker cap with provenance metadata.
 * In CI, preserves `ciDefault` untouched so CI runner allocations never drift.
 * Locally, honors `cliMaxWorkers`, then `LINGER_LOCAL_MAX_WORKERS` (clamped to
 * `Math.max(1, availableParallelism())`), then `Math.min(localDefault, cpuCap)`.
 */
export function resolveLocalMaxWorkers({
  env = process.env,
  cliMaxWorkers = undefined,
  ciDefault = undefined,
  localDefault = DEFAULT_LOCAL_MAX_WORKERS,
  cpuCount = availableParallelism(),
} = {}) {
  if (isCiEnvironment(env)) {
    return {
      workers: ciDefault,
      source: "ci",
      isCi: true,
    };
  }

  const maxCap = normalizeCpuCap(cpuCount);

  const boundedCli = parseBoundedWorkerOverride(cliMaxWorkers, maxCap);
  if (boundedCli !== null) {
    return {
      workers: boundedCli,
      source: "cli",
      isCi: false,
    };
  }

  const boundedEnv = parseBoundedWorkerOverride(
    env?.LINGER_LOCAL_MAX_WORKERS,
    maxCap,
  );
  if (boundedEnv !== null) {
    return {
      workers: boundedEnv,
      source: "env",
      isCi: false,
    };
  }

  const safeLocalDefault =
    Number.isSafeInteger(localDefault) && localDefault > 0
      ? localDefault
      : DEFAULT_LOCAL_MAX_WORKERS;
  return {
    workers: Math.max(1, Math.min(safeLocalDefault, maxCap)),
    source: "default",
    isCi: false,
  };
}

/**
 * Resolves `test.maxWorkers` for a Vitest config file.
 * Strictly returns `ciMaxWorkers` unchanged when `process.env.CI` is active.
 */
export function resolveVitestMaxWorkers(
  ciMaxWorkers,
  {
    env = process.env,
    localDefault = DEFAULT_LOCAL_MAX_WORKERS,
    cpuCount = availableParallelism(),
  } = {},
) {
  if (isCiEnvironment(env)) {
    return ciMaxWorkers;
  }

  const maxCap = normalizeCpuCap(cpuCount);
  const boundedEnv = parseBoundedWorkerOverride(
    env?.LINGER_LOCAL_MAX_WORKERS,
    maxCap,
  );
  if (boundedEnv !== null) {
    return boundedEnv;
  }

  const safeLocalDefault =
    Number.isSafeInteger(localDefault) && localDefault > 0
      ? localDefault
      : DEFAULT_LOCAL_MAX_WORKERS;
  const defaultCap = Math.max(1, Math.min(safeLocalDefault, maxCap));
  return ciMaxWorkers === undefined
    ? defaultCap
    : Math.min(ciMaxWorkers, defaultCap);
}
