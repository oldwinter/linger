#!/usr/bin/env node
// One-way escape-hatch & rendering-risk code-health ratchet.
// Freezes existing counts per file and blocks new production occurrences of:
//   - eslint-disable comments
//   - Go //nolint directives
//   - TypeScript `as any` / `: any` escape hatches
//   - TypeScript `@ts-ignore` / `@ts-expect-error` directives
//   - Zero-argument whole-store subscriptions `useXxxStore()`
//   - `dangerouslySetInnerHTML`

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  assertWritableBaselineTarget,
  compareCodepoint,
  DEFAULT_REPO_ROOT,
  discoverCandidateFiles,
  EXEMPT_DIR_PREFIXES,
  EXEMPT_DIR_SEGMENTS,
  EXEMPT_FILE_PATTERN,
  hasGeneratedHeader,
  normalizeRepoPath,
  parseJsonStrict,
  partitionViolationsByTouched,
  resolveTouchedFiles,
  SCAN_ROOTS,
  writeBaselineAtomically,
} from "../file-size-ratchet.mjs";
import {
  EXTRA_EXEMPT_FILE_PATTERN,
  isJsxFilePath,
  JS_SOURCE_EXTENSIONS,
  stripGoSource,
  stripJsSource,
} from "./sync-io-ratchet.mjs";

export const BASELINE_VERSION = 1;

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_BASELINE_PATH = path.join(
  SCRIPT_DIR,
  "code-health-baseline.json",
);

export const METRIC_NAMES = Object.freeze([
  "dangerouslySetInnerHTML",
  "eslintDisable",
  "goNolint",
  "tsAny",
  "tsIgnore",
  "zeroArgStore",
]);

const SOURCE_EXTENSIONS = new Set([".go", ...JS_SOURCE_EXTENSIONS]);
const TS_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts"]);
const RESERVED_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const ESLINT_DISABLE_RE =
  /(?:\/\/|\/\*)[ \t]*eslint-disable(?:-next-line|-line)?\b/g;
const GO_NOLINT_RE = /\/\/\s*nolint\b/g;
const TS_ANY_RE = /(?:\bas\s+any\b|(?<!:):\s*any(?=\s*(?:[,;)=|&>}[\]{]|$)))/g;
const TS_IGNORE_RE = /(?:\/\/+|\/\*)[ \t]*@ts-(?:ignore|expect-error)\b/g;
const ZERO_ARG_STORE_RE = /\buse[A-Z][A-Za-z0-9_]*Store\s*\(\s*\)/g;
const DANGEROUS_HTML_RE = /\bdangerouslySetInnerHTML\b/g;
const JS_CODE_HEALTH_FAST_RE =
  /eslint-disable|dangerouslySetInnerHTML|Store\s*\(|@ts-(?:ignore|expect-error)|(?:\bas\s+any\b|:\s*any\b)/;

const isObj = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const errMsg = (e) => (e instanceof Error ? e.message : String(e));

export function isCodeHealthSourcePath(filePath) {
  const rel = normalizeRepoPath(filePath);
  if (!rel || rel.startsWith("../")) return false;
  const parts = rel.split("/");
  if (parts.length < 2 || !SCAN_ROOTS.includes(parts[0])) return false;
  if (!SOURCE_EXTENSIONS.has(path.posix.extname(rel))) return false;
  return (
    !EXEMPT_DIR_PREFIXES.some((prefix) => rel.startsWith(prefix)) &&
    !parts.slice(1, -1).some((seg) => EXEMPT_DIR_SEGMENTS.has(seg)) &&
    !EXEMPT_FILE_PATTERN.test(rel) &&
    !EXTRA_EXEMPT_FILE_PATTERN.test(rel)
  );
}

function countMatches(text, regex) {
  let count = 0;
  for (const match of text.matchAll(regex)) {
    if (match[0].length > 0) count += 1;
  }
  return count;
}

export function analyzeCodeHealthSource(source, relPath) {
  const counts = {
    dangerouslySetInnerHTML: 0,
    eslintDisable: 0,
    goNolint: 0,
    tsAny: 0,
    tsIgnore: 0,
    zeroArgStore: 0,
  };
  const ext = path.posix.extname(normalizeRepoPath(relPath));
  if (ext === ".go") {
    if (!source.includes("nolint")) return counts;
    const { comments } = stripGoSource(source);
    counts.goNolint = countMatches(comments, GO_NOLINT_RE);
    return counts;
  }

  if (!JS_CODE_HEALTH_FAST_RE.test(source)) {
    return counts;
  }
  const { code, comments } = stripJsSource(source, {
    isJsx: isJsxFilePath(relPath),
  });
  counts.eslintDisable = countMatches(comments, ESLINT_DISABLE_RE);
  counts.dangerouslySetInnerHTML = countMatches(code, DANGEROUS_HTML_RE);

  for (const match of code.matchAll(ZERO_ARG_STORE_RE)) {
    const before = code.slice(Math.max(0, match.index - 24), match.index);
    // Exclude hook function declarations (`export function useFooStore() { ... }`).
    if (/\bfunction\s+$/.test(before)) continue;
    const after = code.slice(
      match.index + match[0].length,
      match.index + match[0].length + 12,
    );
    // Exclude class method bodies (`useFooStore() {`) and interface/type method
    // signatures (`useFooStore(): State;`) while preserving ternary calls
    // (`cond ? useFooStore() : fallback`).
    if (/^\s*\{/.test(after)) continue;
    if (/^\s*:/.test(after)) {
      const lineStart = code.lastIndexOf("\n", match.index) + 1;
      const beforeOnLine = code.slice(lineStart, match.index);
      if (!beforeOnLine.includes("?")) continue;
    }
    counts.zeroArgStore += 1;
  }

  if (TS_EXTENSIONS.has(ext)) {
    counts.tsAny = countMatches(code, TS_ANY_RE);
    counts.tsIgnore = countMatches(comments, TS_IGNORE_RE);
  }
  return counts;
}

function validateMetricMap(rawMap, metricName) {
  if (!isObj(rawMap)) {
    throw new Error(`Baseline metric "${metricName}" must be an object`);
  }
  const clean = Object.create(null);
  let prevKey = null;
  for (const [key, count] of Object.entries(rawMap)) {
    const parts = typeof key === "string" ? key.split("/") : [];
    if (
      typeof key !== "string" ||
      key.length === 0 ||
      key !== key.trim() ||
      key.includes("\\") ||
      key.includes("\0") ||
      key.startsWith("/") ||
      /^[A-Za-z]:/.test(key) ||
      parts.length < 2 ||
      !SCAN_ROOTS.includes(parts[0]) ||
      parts.some(
        (s) => s === "" || s === "." || s === ".." || RESERVED_KEYS.has(s),
      )
    ) {
      throw new Error(
        `Invalid baseline path key in metric "${metricName}": ${JSON.stringify(key)}`,
      );
    }
    if (prevKey !== null && compareCodepoint(prevKey, key) >= 0) {
      throw new Error(
        `Baseline metric "${metricName}" keys must be strictly sorted and unique: "${prevKey}" before "${key}"`,
      );
    }
    if (!Number.isSafeInteger(count) || count < 1) {
      throw new Error(
        `Baseline count for "${key}" in "${metricName}" must be an integer >= 1 (got ${String(count)})`,
      );
    }
    prevKey = key;
    clean[key] = count;
  }
  return clean;
}

export function validateBaseline(raw) {
  if (!isObj(raw)) throw new Error("Baseline must be a JSON object");
  if (raw.version !== BASELINE_VERSION) {
    throw new Error(`Unsupported baseline version: ${String(raw.version)}`);
  }
  if (!isObj(raw.metrics)) {
    throw new Error("Baseline metrics must be an object");
  }
  const extraKeys = Object.keys(raw.metrics).filter(
    (k) => !METRIC_NAMES.includes(k),
  );
  if (extraKeys.length > 0) {
    throw new Error(`Unknown baseline metric(s): ${extraKeys.join(", ")}`);
  }
  const metrics = Object.create(null);
  for (const name of METRIC_NAMES) {
    metrics[name] = validateMetricMap(raw.metrics[name] ?? {}, name);
  }
  return { version: BASELINE_VERSION, metrics };
}

export const formatBaselineJson = (baseline) =>
  `${JSON.stringify(validateBaseline(baseline), null, 2)}\n`;

export const loadBaseline = (baselinePath = DEFAULT_BASELINE_PATH) =>
  validateBaseline(parseJsonStrict(fs.readFileSync(baselinePath, "utf8")));

export function scanCodeHealth(rootDir, opts = {}) {
  const metrics = Object.fromEntries(
    METRIC_NAMES.map((name) => [name, new Map()]),
  );
  let scannedCount = 0;

  const processFile = (relPath, content) => {
    scannedCount += 1;
    const counts = analyzeCodeHealthSource(content, relPath);
    for (const name of METRIC_NAMES) {
      if (counts[name] > 0) metrics[name].set(relPath, counts[name]);
    }
  };

  if (opts.snapshot) {
    for (const [relPath, entry] of opts.snapshot.files) {
      if (!isCodeHealthSourcePath(relPath)) continue;
      processFile(relPath, entry.content);
    }
    return { metrics, scannedCount };
  }

  for (const relPath of discoverCandidateFiles(rootDir, opts)) {
    if (!isCodeHealthSourcePath(relPath)) continue;
    const absPath = path.join(rootDir, relPath);
    let st;
    try {
      st = fs.lstatSync(absPath);
    } catch {
      continue;
    }
    if (st.isSymbolicLink() || !st.isFile()) continue;
    const content = fs.readFileSync(absPath, "utf8");
    if (hasGeneratedHeader(content)) continue;
    processFile(relPath, content);
  }
  return { metrics, scannedCount };
}

export function evaluateCodeHealthRatchet(scan, rawBaseline, opts = {}) {
  const baseline = validateBaseline(rawBaseline);
  const rawViolations = [];
  const ratchetDownCandidates = [];
  const staleBaselineEntries = [];
  const totals = {};

  for (const metric of METRIC_NAMES) {
    const currentMap = scan.metrics[metric];
    const allowedObj = baseline.metrics[metric];
    totals[metric] = [...currentMap.values()].reduce((a, b) => a + b, 0);

    const keys = new Set([...currentMap.keys(), ...Object.keys(allowedObj)]);
    for (const relPath of [...keys].sort(compareCodepoint)) {
      const current = currentMap.get(relPath) ?? 0;
      const allowed = allowedObj[relPath] ?? 0;
      if (current > allowed) {
        rawViolations.push({
          metric,
          path: relPath,
          current,
          allowed,
          overage: current - allowed,
        });
      } else if (allowed > 0 && current === 0) {
        staleBaselineEntries.push({ metric, path: relPath, baseline: allowed });
      } else if (allowed > 0 && current < allowed) {
        ratchetDownCandidates.push({
          metric,
          path: relPath,
          baseline: allowed,
          current,
        });
      }
    }
  }

  const { blocking, warnings, scopeMode } = partitionViolationsByTouched(
    rawViolations,
    opts.touchedFiles ?? null,
  );
  return {
    ok: blocking.length === 0,
    scopeMode,
    scannedCount: scan.scannedCount,
    totals,
    violations: blocking,
    warnings,
    ratchetDownCandidates,
    staleBaselineEntries,
  };
}

export function checkCodeHealthRatchet(opts = {}) {
  const rootDir = opts.rootDir ?? DEFAULT_REPO_ROOT;
  const baseline = loadBaseline(opts.baselinePath ?? DEFAULT_BASELINE_PATH);
  const strictAll = Boolean(opts.strictAll);
  let touchedInfo = null;
  let touchedFiles = opts.touchedFiles;
  if (touchedFiles === undefined && opts.base) {
    touchedInfo = resolveTouchedFiles(rootDir, opts.base, {
      head: opts.head ?? null,
      gitExec: opts.gitExec ?? null,
    });
    touchedFiles = strictAll ? null : touchedInfo.touchedFiles;
  } else if (strictAll || touchedFiles === undefined) {
    touchedFiles = null;
  }
  const scan = scanCodeHealth(rootDir, opts);
  const hasBaselineEntries = METRIC_NAMES.some(
    (name) => Object.keys(baseline.metrics[name]).length > 0,
  );
  if (scan.scannedCount === 0 && hasBaselineEntries) {
    throw new Error(
      `code-health-ratchet scanned 0 production files under ${rootDir} while baseline is non-empty`,
    );
  }
  return {
    ...evaluateCodeHealthRatchet(scan, baseline, { touchedFiles }),
    base: opts.base ?? null,
    mergeBase: opts.mergeBase ?? touchedInfo?.mergeBase ?? null,
    strictAll,
  };
}

export function updateCodeHealthBaseline(opts = {}) {
  const rootDir = opts.rootDir ?? DEFAULT_REPO_ROOT;
  const baselinePath = opts.baselinePath ?? DEFAULT_BASELINE_PATH;
  const prune = Boolean(opts.prune);
  const allowIncrease = Boolean(opts.allowIncrease);
  if (prune && allowIncrease) {
    throw new Error("--allow-increase cannot be used with --prune");
  }
  assertWritableBaselineTarget(baselinePath);
  const existing = fs.existsSync(baselinePath)
    ? loadBaseline(baselinePath)
    : {
        version: BASELINE_VERSION,
        metrics: Object.fromEntries(
          METRIC_NAMES.map((name) => [name, Object.create(null)]),
        ),
      };
  const scan = scanCodeHealth(rootDir, opts);
  const hasBaselineEntries = METRIC_NAMES.some(
    (name) => Object.keys(existing.metrics[name]).length > 0,
  );
  if (scan.scannedCount === 0 && hasBaselineEntries) {
    throw new Error(
      `code-health-ratchet scanned 0 production files under ${rootDir} while baseline is non-empty`,
    );
  }

  const nextMetrics = Object.create(null);
  const lowered = [];
  const removed = [];
  const added = [];
  const increased = [];
  const blockedIncreases = [];

  for (const metric of METRIC_NAMES) {
    const currentMap = scan.metrics[metric];
    const prevObj = existing.metrics[metric];
    const nextMap = Object.create(null);
    const keys = new Set([...currentMap.keys(), ...Object.keys(prevObj)]);
    for (const key of [...keys].sort(compareCodepoint)) {
      const current = currentMap.get(key) ?? 0;
      const previous = prevObj[key] ?? 0;
      if (current === 0) {
        if (previous > 0) removed.push({ metric, path: key, previous });
        continue;
      }
      if (previous === 0) {
        if (!allowIncrease) {
          blockedIncreases.push({ metric, path: key, previous: 0, current });
        }
        added.push({ metric, path: key, previous: 0, current });
        nextMap[key] = current;
      } else if (current > previous) {
        if (!allowIncrease) {
          blockedIncreases.push({ metric, path: key, previous, current });
        }
        increased.push({ metric, path: key, previous, current });
        nextMap[key] = current;
      } else {
        if (current < previous) {
          lowered.push({ metric, path: key, previous, current });
        }
        nextMap[key] = current;
      }
    }
    nextMetrics[metric] = nextMap;
  }

  const ok = blockedIncreases.length === 0;
  const baseline = { version: BASELINE_VERSION, metrics: nextMetrics };
  if (ok) {
    writeBaselineAtomically(baselinePath, formatBaselineJson(baseline));
  }
  return {
    ok,
    written: ok,
    scannedCount: scan.scannedCount,
    lowered,
    removed,
    added,
    increased,
    blockedIncreases,
    baseline,
  };
}

export function pruneCodeHealthBaseline(opts = {}) {
  if (opts.allowIncrease) {
    throw new Error("--allow-increase cannot be used with --prune");
  }
  return updateCodeHealthBaseline({
    ...opts,
    allowIncrease: false,
    prune: true,
  });
}

function formatCodeHealthViolationDetail(v) {
  return `[${v.metric}] ${v.path}: ${v.current} exceeds frozen cap ${v.allowed} (+${v.overage}). Remove the escape hatch or selector-scope the store subscription.`;
}

export function formatCheckReport(result) {
  const summary = METRIC_NAMES.map((m) => `${m}=${result.totals[m]}`).join(
    ", ",
  );
  const warnings = result.warnings ?? [];
  const warnRows = warnings.map(
    (w) =>
      `  [WARN] ${formatCodeHealthViolationDetail(w)} (untouched baseline drift; non-blocking in --base PR mode)`,
  );
  if (result.ok) {
    if (warnRows.length === 0) {
      return `code-health-ratchet: PASS (${result.scannedCount} production files scanned; ${summary}; 0 violations)\n`;
    }
    return `code-health-ratchet: PASS with ${warnRows.length} warning(s) (${result.scannedCount} production files scanned; ${summary}; 0 blocking violations, ${warnRows.length} untouched baseline drift)\n${warnRows.join("\n")}\n`;
  }
  const rows = result.violations.map(
    (v) => `  - ${formatCodeHealthViolationDetail(v)}`,
  );
  const warnBlock =
    warnRows.length > 0
      ? `\nNon-blocking warnings (${warnRows.length} untouched baseline drift):\n${warnRows.join("\n")}`
      : "";
  return `code-health-ratchet: FAIL (${result.violations.length} violation(s) across ${result.scannedCount} production files)\n${rows.join("\n")}${warnBlock}\n`;
}

export function formatUpdateReport(result, mode = "prune") {
  const label = mode === "prune" ? "PRUNED" : "UPDATED";
  if (result.ok) {
    return `code-health-ratchet: ${label} baseline (${result.scannedCount} files; lowered=${result.lowered.length}, removed=${result.removed.length}, added=${result.added.length}, increased=${result.increased.length})\n`;
  }
  const rows = result.blockedIncreases.map(
    (x) => `  - [${x.metric}] ${x.path}: ${x.previous} -> ${x.current}`,
  );
  return `code-health-ratchet: REFUSED --${mode} (${result.blockedIncreases.length} increase(s) blocked)\n${rows.join("\n")}\n`;
}

const CLI_USAGE =
  "Usage: node scripts/ratchets/code-health-ratchet.mjs [--check [--base <ref> [--head <ref>]] [--strict-all] | --prune | --update [--allow-increase]] [--root <dir>] [--baseline <path>] [--json]\n";

export function parseCliArgs(argv) {
  const opts = {
    mode: "check",
    allowIncrease: false,
    strictAll: false,
    base: null,
    head: null,
    json: false,
    help: false,
    rootDir: DEFAULT_REPO_ROOT,
    baselinePath: DEFAULT_BASELINE_PATH,
  };
  let seenMode = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      const value = i + 1 < argv.length ? argv[i + 1] : "";
      if (!value || value.startsWith("-")) {
        throw new Error(`${arg} requires a value`);
      }
      i += 1;
      return value;
    };
    if (arg === "--check" || arg === "--prune" || arg === "--update") {
      const mode = arg.slice(2);
      if (seenMode !== null && seenMode !== mode) {
        throw new Error(`Cannot combine --${seenMode} and --${mode}`);
      }
      seenMode = mode;
      opts.mode = mode;
    } else if (arg === "--allow-increase") opts.allowIncrease = true;
    else if (arg === "--strict-all") opts.strictAll = true;
    else if (arg === "--base") opts.base = next();
    else if (arg === "--head") opts.head = next();
    else if (arg === "--json") opts.json = true;
    else if (arg === "--help" || arg === "-h") opts.help = true;
    else if (arg === "--root") opts.rootDir = path.resolve(next());
    else if (arg === "--baseline") opts.baselinePath = path.resolve(next());
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (opts.allowIncrease && opts.mode !== "update") {
    throw new Error(
      opts.mode === "prune"
        ? "--allow-increase cannot be used with --prune"
        : "--allow-increase requires --update",
    );
  }
  if (opts.head && !opts.base) {
    throw new Error("--head requires --base");
  }
  if (opts.base && opts.mode !== "check") {
    throw new Error("--base requires --check");
  }
  if (opts.strictAll && opts.mode !== "check") {
    throw new Error("--strict-all requires --check");
  }
  return opts;
}

export function runCli(
  argv = process.argv.slice(2),
  io = { stdout: process.stdout, stderr: process.stderr },
) {
  let stage = "parse";
  try {
    const opts = parseCliArgs(argv);
    if (opts.help) return (io.stdout.write(CLI_USAGE), 0);
    stage = "run";
    const result =
      opts.mode === "prune"
        ? pruneCodeHealthBaseline(opts)
        : opts.mode === "update"
          ? updateCodeHealthBaseline(opts)
          : checkCodeHealthRatchet(opts);
    const out = opts.json
      ? `${JSON.stringify(result, null, 2)}\n`
      : opts.mode === "check"
        ? formatCheckReport(result)
        : formatUpdateReport(result, opts.mode);
    (opts.json || result.ok ? io.stdout : io.stderr).write(out);
    return result.ok ? 0 : 1;
  } catch (err) {
    io.stderr.write(`code-health-ratchet: ${errMsg(err)}\n`);
    return stage === "parse" ? 2 : 1;
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  process.exitCode = runCli();
}
