#!/usr/bin/env node
// One-way vague-filename ratchet for production source files.
// Freezes existing *utils* / *helpers* / *misc* / *common* production files,
// explicitly exempts the product module apps/web/src/features/helpers/, and
// blocks newly added catch-all filenames.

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
  JS_SOURCE_EXTENSIONS,
} from "./sync-io-ratchet.mjs";

export const BASELINE_VERSION = 1;

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_BASELINE_PATH = path.join(
  SCRIPT_DIR,
  "vague-names-baseline.json",
);

export const EXEMPT_PRODUCT_PREFIXES = Object.freeze([
  "apps/web/src/features/helpers/",
]);

export const VAGUE_FILENAME_PATTERN = /(?:utils|helpers|misc|common)/i;

const SOURCE_EXTENSIONS = new Set([".go", ...JS_SOURCE_EXTENSIONS]);
const RESERVED_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const isObj = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const errMsg = (e) => (e instanceof Error ? e.message : String(e));

export function isVagueTargetSourcePath(filePath) {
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

export function isExemptProductPath(
  filePath,
  exemptPrefixes = EXEMPT_PRODUCT_PREFIXES,
) {
  const rel = normalizeRepoPath(filePath);
  return exemptPrefixes.some((prefix) => rel.startsWith(prefix));
}

export function isVagueFilename(
  filePath,
  exemptPrefixes = EXEMPT_PRODUCT_PREFIXES,
) {
  const rel = normalizeRepoPath(filePath);
  if (!isVagueTargetSourcePath(rel)) return false;
  if (isExemptProductPath(rel, exemptPrefixes)) return false;
  const base = path.posix.basename(rel);
  const ext = path.posix.extname(base);
  const stem = base.slice(0, base.length - ext.length);
  return VAGUE_FILENAME_PATTERN.test(stem);
}

function validateRepoKey(key) {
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
    throw new Error(`Invalid baseline path entry: ${JSON.stringify(key)}`);
  }
}

export function validateBaseline(raw) {
  if (!isObj(raw)) throw new Error("Baseline must be a JSON object");
  if (raw.version !== BASELINE_VERSION) {
    throw new Error(`Unsupported baseline version: ${String(raw.version)}`);
  }
  if (!Array.isArray(raw.exemptPrefixes)) {
    throw new Error("Baseline exemptPrefixes must be an array");
  }
  const exemptPrefixes = [];
  for (const prefix of raw.exemptPrefixes) {
    if (
      typeof prefix !== "string" ||
      !prefix.endsWith("/") ||
      prefix.includes("\\") ||
      prefix.startsWith("/")
    ) {
      throw new Error(`Invalid exemptPrefix: ${JSON.stringify(prefix)}`);
    }
    exemptPrefixes.push(prefix);
  }
  if (!Array.isArray(raw.files)) {
    throw new Error("Baseline files must be an array");
  }
  const files = [];
  let prev = null;
  for (const entry of raw.files) {
    validateRepoKey(entry);
    if (prev !== null && compareCodepoint(prev, entry) >= 0) {
      throw new Error(
        `Baseline files must be strictly sorted and unique: "${prev}" before "${entry}"`,
      );
    }
    prev = entry;
    files.push(entry);
  }
  return { version: BASELINE_VERSION, exemptPrefixes, files };
}

export function formatBaselineJson(baseline) {
  const valid = validateBaseline(baseline);
  const inlineExempt = `[${valid.exemptPrefixes.map((p) => JSON.stringify(p)).join(", ")}]`;
  const exemptBlock =
    valid.exemptPrefixes.length === 0
      ? "[]"
      : `  "exemptPrefixes": ${inlineExempt},`.length <= 80
        ? inlineExempt
        : `[\n${valid.exemptPrefixes.map((p) => `    ${JSON.stringify(p)}`).join(",\n")}\n  ]`;
  const inlineFiles = `[${valid.files.map((f) => JSON.stringify(f)).join(", ")}]`;
  const filesBlock =
    valid.files.length === 0
      ? "[]"
      : `  "files": ${inlineFiles}`.length <= 80
        ? inlineFiles
        : `[\n${valid.files.map((f) => `    ${JSON.stringify(f)}`).join(",\n")}\n  ]`;
  return `{\n  "version": ${valid.version},\n  "exemptPrefixes": ${exemptBlock},\n  "files": ${filesBlock}\n}\n`;
}

export const loadBaseline = (baselinePath = DEFAULT_BASELINE_PATH) =>
  validateBaseline(parseJsonStrict(fs.readFileSync(baselinePath, "utf8")));

export function scanVagueNames(rootDir, opts = {}) {
  const exemptPrefixes = opts.exemptPrefixes ?? EXEMPT_PRODUCT_PREFIXES;
  const vagueFiles = [];
  let scannedCount = 0;
  let exemptedProductCount = 0;

  if (opts.snapshot) {
    for (const relPath of opts.snapshot.files.keys()) {
      if (!isVagueTargetSourcePath(relPath)) continue;
      scannedCount += 1;
      if (isExemptProductPath(relPath, exemptPrefixes)) {
        exemptedProductCount += 1;
        continue;
      }
      if (isVagueFilename(relPath, exemptPrefixes)) {
        vagueFiles.push(relPath);
      }
    }
    vagueFiles.sort(compareCodepoint);
    return { vagueFiles, scannedCount, exemptedProductCount };
  }

  for (const relPath of discoverCandidateFiles(rootDir, opts)) {
    if (!isVagueTargetSourcePath(relPath)) continue;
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
    scannedCount += 1;
    if (isExemptProductPath(relPath, exemptPrefixes)) {
      exemptedProductCount += 1;
      continue;
    }
    if (isVagueFilename(relPath, exemptPrefixes)) {
      vagueFiles.push(relPath);
    }
  }
  vagueFiles.sort(compareCodepoint);
  return { vagueFiles, scannedCount, exemptedProductCount };
}

export function evaluateVagueNamesRatchet(scan, rawBaseline, opts = {}) {
  const baseline = validateBaseline(rawBaseline);
  const frozenSet = new Set(baseline.files);
  const currentSet = new Set(scan.vagueFiles);

  const rawViolations = scan.vagueFiles
    .filter((relPath) => !frozenSet.has(relPath))
    .map((relPath) => ({
      path: relPath,
      kind: "new_vague_filename",
    }));

  const staleBaselineEntries = baseline.files.filter(
    (relPath) => !currentSet.has(relPath),
  );
  const { blocking, warnings, scopeMode } = partitionViolationsByTouched(
    rawViolations,
    opts.touchedFiles ?? null,
  );

  return {
    ok: blocking.length === 0,
    scopeMode,
    scannedCount: scan.scannedCount,
    vagueCount: scan.vagueFiles.length,
    baselineCount: baseline.files.length,
    exemptedProductCount: scan.exemptedProductCount,
    violations: blocking,
    warnings,
    staleBaselineEntries,
  };
}

export function checkVagueNamesRatchet(opts = {}) {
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
  const scan = scanVagueNames(rootDir, {
    ...opts,
    exemptPrefixes: baseline.exemptPrefixes,
  });
  if (scan.scannedCount === 0 && baseline.files.length > 0) {
    throw new Error(
      `vague-names-ratchet scanned 0 production files under ${rootDir} while baseline is non-empty`,
    );
  }
  return {
    ...evaluateVagueNamesRatchet(scan, baseline, { touchedFiles }),
    base: opts.base ?? null,
    mergeBase: opts.mergeBase ?? touchedInfo?.mergeBase ?? null,
    strictAll,
  };
}

export function updateVagueNamesBaseline(opts = {}) {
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
        exemptPrefixes: [...EXEMPT_PRODUCT_PREFIXES],
        files: [],
      };
  const scan = scanVagueNames(rootDir, {
    ...opts,
    exemptPrefixes: existing.exemptPrefixes,
  });
  if (scan.scannedCount === 0 && existing.files.length > 0) {
    throw new Error(
      `vague-names-ratchet scanned 0 production files under ${rootDir} while baseline is non-empty`,
    );
  }
  const prevSet = new Set(existing.files);
  const currentSet = new Set(scan.vagueFiles);

  const added = scan.vagueFiles.filter((p) => !prevSet.has(p));
  const removed = existing.files.filter((p) => !currentSet.has(p));
  const blockedIncreases = allowIncrease
    ? []
    : added.map((p) => ({ path: p, kind: "new_vague_filename" }));

  const nextFiles = scan.vagueFiles.filter(
    (p) => prevSet.has(p) || allowIncrease,
  );
  const baseline = {
    version: BASELINE_VERSION,
    exemptPrefixes: existing.exemptPrefixes,
    files: nextFiles,
  };
  const ok = blockedIncreases.length === 0;
  if (ok) {
    writeBaselineAtomically(baselinePath, formatBaselineJson(baseline));
  }
  return {
    ok,
    written: ok,
    scannedCount: scan.scannedCount,
    baselineCount: nextFiles.length,
    added,
    removed,
    blockedIncreases,
    baseline,
  };
}

export function pruneVagueNamesBaseline(opts = {}) {
  if (opts.allowIncrease) {
    throw new Error("--allow-increase cannot be used with --prune");
  }
  return updateVagueNamesBaseline({
    ...opts,
    allowIncrease: false,
    prune: true,
  });
}

function formatVagueNameViolationDetail(v) {
  return `${v.path}: catch-all filename (*utils*/*helpers*/*misc*/*common*) is forbidden for new production modules. Name the file after its domain responsibility instead.`;
}

export function formatCheckReport(result) {
  const warnings = result.warnings ?? [];
  const warnRows = warnings.map(
    (w) =>
      `  [WARN] ${formatVagueNameViolationDetail(w)} (untouched baseline drift; non-blocking in --base PR mode)`,
  );
  if (result.ok) {
    if (warnRows.length === 0) {
      return `vague-names-ratchet: PASS (${result.scannedCount} production files scanned, ${result.baselineCount} frozen vague names, ${result.exemptedProductCount} product-exempt, 0 violations)\n`;
    }
    return `vague-names-ratchet: PASS with ${warnRows.length} warning(s) (${result.scannedCount} production files scanned, ${result.baselineCount} frozen vague names, ${result.exemptedProductCount} product-exempt, 0 blocking violations, ${warnRows.length} untouched baseline drift)\n${warnRows.join("\n")}\n`;
  }
  const rows = result.violations.map(
    (v) => `  - ${formatVagueNameViolationDetail(v)}`,
  );
  const warnBlock =
    warnRows.length > 0
      ? `\nNon-blocking warnings (${warnRows.length} untouched baseline drift):\n${warnRows.join("\n")}`
      : "";
  return `vague-names-ratchet: FAIL (${result.violations.length} violation(s) across ${result.scannedCount} production files)\n${rows.join("\n")}${warnBlock}\n`;
}

export function formatUpdateReport(result, mode = "prune") {
  const label = mode === "prune" ? "PRUNED" : "UPDATED";
  if (result.ok) {
    return `vague-names-ratchet: ${label} baseline (${result.baselineCount} frozen files; removed=${result.removed.length}, added=${result.added.length})\n`;
  }
  const rows = result.blockedIncreases.map((x) => `  - ${x.path}`);
  return `vague-names-ratchet: REFUSED --${mode} (${result.blockedIncreases.length} new vague filename(s) blocked)\n${rows.join("\n")}\n`;
}

const CLI_USAGE =
  "Usage: node scripts/ratchets/vague-names-ratchet.mjs [--check [--base <ref> [--head <ref>]] [--strict-all] | --prune | --update [--allow-increase]] [--root <dir>] [--baseline <path>] [--json]\n";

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
        ? pruneVagueNamesBaseline(opts)
        : opts.mode === "update"
          ? updateVagueNamesBaseline(opts)
          : checkVagueNamesRatchet(opts);
    const out = opts.json
      ? `${JSON.stringify(result, null, 2)}\n`
      : opts.mode === "check"
        ? formatCheckReport(result)
        : formatUpdateReport(result, opts.mode);
    (opts.json || result.ok ? io.stdout : io.stderr).write(out);
    return result.ok ? 0 : 1;
  } catch (err) {
    io.stderr.write(`vague-names-ratchet: ${errMsg(err)}\n`);
    return stage === "parse" ? 2 : 1;
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  process.exitCode = runCli();
}
