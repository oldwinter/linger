// G1 Architecture File-Size Ratchet Guard.
// Caps new production source files (.go, .ts, .tsx under apps/ and packages/)
// at 1000 LOC, freezes legacy > 1000 LOC monoliths with a +50 LOC margin,
// and enforces monotonic downward baseline updates.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";

export const BASELINE_VERSION = 1;
export const NEW_FILE_MAX_LINES = 1000;
export const LEGACY_GROWTH_MARGIN = 50;
export const SCAN_ROOTS = Object.freeze(["apps", "packages"]);
export const SOURCE_EXTENSIONS = new Set([".go", ".ts", ".tsx"]);
export const EXEMPT_DIR_SEGMENTS = new Set(
  "node_modules dist build .next out coverage vendor testdata fixtures generated contracts-go __tests__ locales i18n test tests e2e testsupport test-support".split(
    " ",
  ),
);
export const EXEMPT_FILE_PATTERN =
  /(?:_test\.go|\.test\.(?:ts|tsx)|\.spec\.(?:ts|tsx)|\.tear\.(?:ts|tsx)|\.system\.ts|\.messages\.(?:ts|tsx)|\.pb\.go|_gen\.go|\.gen\.go|_sql\.go|\.sql\.go|\.d\.ts|\.generated\.ts)$/;
export const GENERATED_HEADER_PATTERN =
  /(?:Code generated|DO NOT EDIT|@generated|auto-generated)/i;

const RESERVED_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_REPO_ROOT = path.resolve(SCRIPT_DIR, "..");
export const DEFAULT_BASELINE_PATH = path.join(
  SCRIPT_DIR,
  "file-size-ratchet-baseline.json",
);

export const compareCodepoint = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const isObj = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const isInt = (n, min) => Number.isInteger(n) && n >= min;
const errMsg = (e) => (e instanceof Error ? e.message : String(e));

export function normalizeRepoPath(filePath) {
  const cleaned = String(filePath ?? "")
    .trim()
    .replaceAll("\\", "/");
  if (!cleaned) return "";
  const rel = path.posix.normalize(cleaned).replace(/^(?:\.\/|\/+)/, "");
  return rel === "." ? "" : rel;
}

export function isTargetSourcePath(filePath) {
  const rel = normalizeRepoPath(filePath);
  if (!rel || rel.startsWith("../")) return false;
  const parts = rel.split("/");
  if (parts.length < 2 || !SCAN_ROOTS.includes(parts[0])) return false;
  if (!SOURCE_EXTENSIONS.has(path.posix.extname(rel))) return false;
  return (
    !parts.slice(1, -1).some((seg) => EXEMPT_DIR_SEGMENTS.has(seg)) &&
    !EXEMPT_FILE_PATTERN.test(rel)
  );
}

export function hasGeneratedHeader(content, maxLines = 10) {
  let end = content.length;
  for (let i = 0, breaks = 0; i < end; i += 1) {
    const ch = content.charCodeAt(i);
    if (ch !== 10 && ch !== 13) continue;
    if ((breaks += 1) === maxLines) {
      end = i;
      break;
    }
    if (ch === 13 && i + 1 < end && content.charCodeAt(i + 1) === 10) i += 1;
  }
  return GENERATED_HEADER_PATTERN.test(content.slice(0, end));
}

export function countLines(content) {
  let end = content.length;
  if (end === 0) return 0;
  const last = content.charCodeAt(end - 1);
  if (last === 10) end -= end > 1 && content.charCodeAt(end - 2) === 13 ? 2 : 1;
  else if (last === 13) end -= 1;
  let lines = 1;
  for (let i = 0; i < end; i += 1) {
    const ch = content.charCodeAt(i);
    if (ch !== 10 && ch !== 13) continue;
    lines += 1;
    if (ch === 13 && i + 1 < end && content.charCodeAt(i + 1) === 10) i += 1;
  }
  return lines;
}

export function validateBaseline(raw) {
  if (!isObj(raw)) throw new Error("Baseline must be a JSON object");
  const { version, newFileMaxLines, legacyGrowthMargin } = raw;
  if (version !== BASELINE_VERSION)
    throw new Error(`Unsupported baseline version: ${String(version)}`);
  if (!isInt(newFileMaxLines, 1))
    throw new Error("Baseline newFileMaxLines must be a positive integer");
  if (!isInt(legacyGrowthMargin, 0))
    throw new Error("Baseline legacyGrowthMargin must be >= 0");
  if (!isObj(raw.files)) throw new Error("Baseline files must be an object");
  const seen = new Map();
  for (const [rawKey, count] of Object.entries(raw.files)) {
    const key = normalizeRepoPath(rawKey);
    if (!key || RESERVED_KEYS.has(key))
      throw new Error(`Invalid baseline path key: ${JSON.stringify(rawKey)}`);
    if (!isInt(count, 1))
      throw new Error(`Invalid line count for "${key}": ${String(count)}`);
    if (seen.has(key)) throw new Error(`Duplicate baseline entry: "${key}"`);
    seen.set(key, count);
  }
  const files = Object.create(null);
  for (const k of [...seen.keys()].sort(compareCodepoint))
    files[k] = seen.get(k);
  return { version, newFileMaxLines, legacyGrowthMargin, files };
}

export const formatBaselineJson = (b) =>
  `${JSON.stringify(validateBaseline(b), null, 2)}\n`;
export const loadBaseline = (p = DEFAULT_BASELINE_PATH) =>
  validateBaseline(JSON.parse(fs.readFileSync(p, "utf8")));

const GIT_LS =
  "-c core.quotePath=false ls-files -z --cached --others --exclude-standard --".split(
    " ",
  );

function tryListGitFiles(rootDir) {
  const io = {
    cwd: rootDir,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    maxBuffer: 64 * 1024 * 1024,
  };
  try {
    const top = execFileSync("git", ["rev-parse", "--show-toplevel"], io);
    if (!top.trim() || fs.realpathSync(top.trim()) !== fs.realpathSync(rootDir))
      return null;
    return execFileSync("git", [...GIT_LS, ...SCAN_ROOTS], io).split("\0");
  } catch {
    return null;
  }
}

function walkFilesystemFiles(rootDir) {
  const found = [];
  for (const root of SCAN_ROOTS) {
    if (!fs.existsSync(path.join(rootDir, root))) continue;
    for (const stack = [root]; stack.length > 0; ) {
      const rel = stack.pop();
      for (const e of fs.readdirSync(path.join(rootDir, rel), {
        withFileTypes: true,
      })) {
        if (e.isSymbolicLink()) continue;
        const child = `${rel}/${e.name}`;
        if (e.isFile()) found.push(child);
        else if (
          e.isDirectory() &&
          e.name !== ".git" &&
          !EXEMPT_DIR_SEGMENTS.has(e.name)
        )
          stack.push(child);
      }
    }
  }
  return found;
}

export function discoverCandidateFiles(rootDir, { scanMode = "auto" } = {}) {
  const gitFiles = scanMode !== "fs" ? tryListGitFiles(rootDir) : null;
  if (scanMode === "git" && gitFiles === null)
    throw new Error(`Not a git repository root: ${rootDir}`);
  const items = (gitFiles ?? walkFilesystemFiles(rootDir))
    .map(normalizeRepoPath)
    .filter(Boolean);
  return [...new Set(items)].sort(compareCodepoint);
}

export function scanProductionFiles(rootDir, options = {}) {
  const files = new Map();
  let exemptGeneratedCount = 0;
  for (const relPath of discoverCandidateFiles(rootDir, options)) {
    if (!isTargetSourcePath(relPath)) continue;
    const absPath = path.join(rootDir, relPath);
    try {
      if (!fs.lstatSync(absPath).isFile()) continue;
    } catch {
      continue;
    }
    const content = fs.readFileSync(absPath, "utf8");
    if (hasGeneratedHeader(content)) exemptGeneratedCount += 1;
    else files.set(relPath, countLines(content));
  }
  return { files, scannedCount: files.size, exemptGeneratedCount };
}

export function evaluateFileSizeRatchet(scannedFiles, rawBaseline) {
  const baseline = validateBaseline(rawBaseline);
  const pairs =
    scannedFiles instanceof Map ? scannedFiles : Object.entries(scannedFiles);
  const scanned = new Map(
    [...pairs].map(([k, v]) => [normalizeRepoPath(k), v]),
  );
  const frozen = new Map(Object.entries(baseline.files));
  const [violations, ratchetDownCandidates] = [[], []];

  for (const p of [...scanned.keys()].sort(compareCodepoint)) {
    const lines = scanned.get(p);
    const baselineLines = frozen.get(p) ?? null;
    const isLegacy = baselineLines !== null;
    const maxLines = isLegacy
      ? baselineLines + baseline.legacyGrowthMargin
      : baseline.newFileMaxLines;
    if (lines > maxLines) {
      const kind = isLegacy
        ? "legacy_file_exceeds_limit"
        : "new_file_exceeds_limit";
      const overage = lines - maxLines;
      violations.push({
        path: p,
        kind,
        lines,
        baselineLines,
        maxLines,
        overage,
      });
    } else if (isLegacy && lines < baselineLines) {
      ratchetDownCandidates.push({ path: p, baselineLines, lines });
    }
  }

  const staleBaselineEntries = [...frozen.keys()]
    .filter((p) => !scanned.has(p))
    .sort(compareCodepoint)
    .map((p) => ({ path: p, baselineLines: frozen.get(p) }));
  const { newFileMaxLines, legacyGrowthMargin } = baseline;
  return {
    ok: violations.length === 0,
    scannedCount: scanned.size,
    baselineCount: frozen.size,
    newFileMaxLines,
    legacyGrowthMargin,
    violations,
    ratchetDownCandidates,
    staleBaselineEntries,
  };
}

export function checkFileSizeRatchet(opts = {}) {
  const scan = scanProductionFiles(opts.rootDir ?? DEFAULT_REPO_ROOT, opts);
  const base = loadBaseline(opts.baselinePath ?? DEFAULT_BASELINE_PATH);
  return {
    ...evaluateFileSizeRatchet(scan.files, base),
    exemptGeneratedCount: scan.exemptGeneratedCount,
  };
}

export function updateFileSizeBaseline(opts = {}) {
  const baselinePath = opts.baselinePath ?? DEFAULT_BASELINE_PATH;
  const allowIncrease = Boolean(opts.allowIncrease);
  const empty = {
    version: BASELINE_VERSION,
    newFileMaxLines: opts.newFileMaxLines ?? NEW_FILE_MAX_LINES,
    legacyGrowthMargin: opts.legacyGrowthMargin ?? LEGACY_GROWTH_MARGIN,
    files: Object.create(null),
  };
  const existing = fs.existsSync(baselinePath)
    ? loadBaseline(baselinePath)
    : empty;
  const scan = scanProductionFiles(opts.rootDir ?? DEFAULT_REPO_ROOT, opts);
  const prevMap = new Map(Object.entries(existing.files));
  const nextFiles = Object.create(null);
  const [added, lowered, increased, blockedIncreases] = [[], [], [], []];
  for (const p of [...scan.files.keys()].sort(compareCodepoint)) {
    const currentLines = scan.files.get(p);
    if (currentLines <= existing.newFileMaxLines) continue;
    const previousLines = prevMap.get(p) ?? null;
    const item = { path: p, previousLines, currentLines };
    if (previousLines === null) {
      if (!allowIncrease) blockedIncreases.push({ ...item, kind: "new_file" });
      added.push(item);
    } else if (currentLines > previousLines) {
      if (!allowIncrease)
        blockedIncreases.push({ ...item, kind: "existing_increased" });
      increased.push(item);
    } else if (currentLines < previousLines) lowered.push(item);
    nextFiles[p] = currentLines;
  }
  const removed = [...prevMap.entries()]
    .filter(([p]) => !Object.hasOwn(nextFiles, p))
    .map(([p, previousLines]) => ({
      path: p,
      previousLines,
      currentLines: scan.files.get(p) ?? null,
    }));
  const baseline = { ...existing, version: BASELINE_VERSION, files: nextFiles };
  const ok = blockedIncreases.length === 0;
  if (ok) {
    fs.mkdirSync(path.dirname(baselinePath), { recursive: true });
    fs.writeFileSync(baselinePath, formatBaselineJson(baseline), "utf8");
  }
  return {
    ok,
    written: ok,
    scannedCount: scan.scannedCount,
    baselineCount: Object.keys(nextFiles).length,
    added,
    lowered,
    increased,
    removed,
    blockedIncreases,
    baseline,
  };
}

export function formatCheckReport(r) {
  if (r.ok)
    return `file-size-ratchet: PASS (${r.scannedCount} production files scanned, ${r.baselineCount} frozen monoliths in baseline, 0 violations)\n`;
  const rows = r.violations.map((v) =>
    v.kind === "new_file_exceeds_limit"
      ? `  - ${v.path}: ${v.lines} lines exceeds new-file cap ${v.maxLines} (+${v.overage}). Split logic into cohesive pure sub-modules (<= ${r.newFileMaxLines} lines each).`
      : `  - ${v.path}: ${v.lines} lines exceeds frozen ratchet cap ${v.maxLines} (baseline ${v.baselineLines} + ${r.legacyGrowthMargin}, +${v.overage}). Extract new logic into a pure sub-module instead of growing this monolith.`,
  );
  return `file-size-ratchet: FAIL (${r.violations.length} violation(s) across ${r.scannedCount} scanned production files)\n${rows.join("\n")}\n`;
}

export function formatUpdateReport(r) {
  if (r.ok)
    return `file-size-ratchet: UPDATED baseline (${r.baselineCount} frozen monoliths across ${r.scannedCount} production files; lowered=${r.lowered.length}, removed=${r.removed.length}, added=${r.added.length}, increased=${r.increased.length})\n`;
  const rows = r.blockedIncreases.map(
    (x) =>
      `  - ${x.path}: ${x.previousLines === null ? `new monolith ${x.currentLines} lines` : `${x.previousLines} -> ${x.currentLines} lines`}`,
  );
  return `file-size-ratchet: REFUSED --update (${r.blockedIncreases.length} baseline increase(s) blocked; pass --allow-increase to permit intentionally)\n${rows.join("\n")}\n`;
}

export function parseCliArgs(argv) {
  const opts = {
    mode: "check",
    allowIncrease: false,
    json: false,
    help: false,
    rootDir: DEFAULT_REPO_ROOT,
    baselinePath: DEFAULT_BASELINE_PATH,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`${arg} requires a value`);
      return argv[(i += 1)];
    };
    if (arg === "--check" || arg === "--update") opts.mode = arg.slice(2);
    else if (arg === "--allow-increase") opts.allowIncrease = true;
    else if (arg === "--json") opts.json = true;
    else if (arg === "--help" || arg === "-h") opts.help = true;
    else if (arg === "--root") opts.rootDir = path.resolve(next());
    else if (arg === "--baseline") opts.baselinePath = path.resolve(next());
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return opts;
}

const CLI_USAGE =
  "Usage: node scripts/file-size-ratchet.mjs [--check | --update [--allow-increase]] [--root <dir>] [--baseline <path>] [--json]\n";

export function runCli(
  argv = process.argv.slice(2),
  io = { stdout: process.stdout, stderr: process.stderr },
) {
  let stage = "parse";
  try {
    const opts = parseCliArgs(argv);
    if (opts.help) return (io.stdout.write(CLI_USAGE), 0);
    stage = "run";
    const isUpdate = opts.mode === "update";
    const result = isUpdate
      ? updateFileSizeBaseline(opts)
      : checkFileSizeRatchet(opts);
    const out = opts.json
      ? `${JSON.stringify(result, null, 2)}\n`
      : isUpdate
        ? formatUpdateReport(result)
        : formatCheckReport(result);
    (opts.json || result.ok ? io.stdout : io.stderr).write(out);
    return result.ok ? 0 : 1;
  } catch (err) {
    io.stderr.write(`file-size-ratchet: ${errMsg(err)}\n`);
    return stage === "parse" ? 2 : 1;
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  process.exitCode = runCli();
}
