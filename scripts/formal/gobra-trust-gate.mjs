#!/usr/bin/env node
// LingerX-native fail-closed Go Gobra proof & mutation trust gate.
// Inspired by githubnext/pdd-kit (MIT)
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  checkGobraRunIntegrity,
  classifyMutationRun,
  lexGoSource,
  matchAnchoredRefuteDiagnostic,
  parseGobraOutput,
  parseRefuteExpectation,
  scanGoFileSoundness,
  scanRequiredContracts,
} from "./gobra-rules.mjs";
import {
  spawnFormalProcess,
  spawnSyncFormalProcess,
} from "./process-spawn.mjs";
import {
  applyMutationReplacements,
  normalizeLineEndings,
} from "./tlc-mutations.mjs";

export {
  checkGobraRunIntegrity,
  classifyMutationRun,
  lexGoSource,
  matchAnchoredRefuteDiagnostic,
  parseGobraOutput,
  parseRefuteExpectation,
  scanGoFileSoundness,
  scanRequiredContracts,
};

const ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const SKILL_DIR = path.join(
  ROOT,
  ".agents/skills/inferencepool-quotamath-gobra",
);
const MUTATIONS_PATH = path.join(SKILL_DIR, "mutations.json");
const CACHE_ROOT = path.join(
  os.homedir(),
  ".cache",
  "linger-formal-verification",
);

export const GOBRA_VERSION = "v26.09";
export const GOBRA_ARCHIVE_URL =
  "https://github.com/viperproject/gobra-ide/releases/download/v2.0.5/GobraToolsLinux.zip";
export const GOBRA_ARCHIVE_SHA256 =
  "bf65e630e723a4f8a56811af2d6d47defe525da42928a1ddcaa264e75c955118";
export const GOBRA_JAR_SHA256 =
  "a6f9bda29ae6c4c2eb32c9375917a0c60aab7bf10a43ee7fb28b29f5a7b087cb";
export const Z3_VERSION = "4.14.1";
export const Z3_ARCHIVE_URL =
  "https://github.com/Z3Prover/z3/releases/download/z3-4.14.1/z3-4.14.1-x64-glibc-2.35.zip";
export const Z3_ARCHIVE_SHA256 =
  "76f797c849ae1487ce08840321d3334720434e0eb1a23e1bd755c3818ffb7265";
export const Z3_BIN_SHA256 =
  "eeda1d126298e593b86c96484f454ebaf88201e814cccaaa7a2e151cdf2eceff";

const DEFAULT_TIMEOUT_MS = 120_000;
const MIN_JAVA_MAJOR = 21;
const MIN_MUTANTS = 10;
const MUTATION_ID_RE = /^[A-Za-z0-9_-]+$/;

const sha256File = (filePath) =>
  createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");

function checkJava21(bin) {
  const res = spawnSyncFormalProcess([bin, "-version"], { encoding: "utf8" });
  if (res.error || res.status !== 0) return null;
  const match = /version\s+"(\d+)(?:\.(\d+))?/.exec(
    `${res.stdout ?? ""}\n${res.stderr ?? ""}`,
  );
  if (!match) return null;
  const first = Number(match[1]);
  const major = first === 1 ? Number(match[2] ?? 0) : first;
  return major >= MIN_JAVA_MAJOR ? { bin, major } : null;
}

export function resolveJava21() {
  if (process.env.JAVA) {
    const found = checkJava21(process.env.JAVA);
    if (found) return found;
    throw new Error(
      `JAVA (${process.env.JAVA}) is not Java ${MIN_JAVA_MAJOR}+`,
    );
  }
  const candidates = ["java"];
  for (const tool of ["java@temurin-21", "java@temurin-25"]) {
    const where = spawnSyncFormalProcess(
      ["mise", "which", "java", "--tool", tool],
      { encoding: "utf8" },
    );
    if (where.status === 0 && where.stdout?.trim()) {
      candidates.push(where.stdout.trim());
    }
  }
  candidates.push(
    path.join(
      os.homedir(),
      ".local/share/mise/installs/java/temurin-21.0/bin/java",
    ),
  );
  for (const candidate of candidates) {
    const found = checkJava21(candidate);
    if (found) return found;
  }
  throw new Error(
    `Java ${MIN_JAVA_MAJOR}+ is required to run Gobra ${GOBRA_VERSION}`,
  );
}

/**
 * Resolves a pinned tool binary from ~/.cache/linger-formal-verification/.
 * Strictly offline by default: fails closed if the pinned binary/archive is
 * missing or fails SHA-256 verification unless `allowDownload: true` is passed.
 */
export async function ensureCachedBinary(
  cfg,
  { allowDownload = false, env = process.env, fetchImpl = fetch } = {},
) {
  const envPath = env[cfg.envKey];
  if (envPath) {
    if (!fs.existsSync(envPath)) {
      throw new Error(`${cfg.envKey} does not exist: ${envPath}`);
    }
    const actual = sha256File(envPath);
    if (actual !== cfg.binarySha256) {
      throw new Error(
        `${cfg.envKey} SHA-256 mismatch: expected ${cfg.binarySha256}, got ${actual}`,
      );
    }
    return envPath;
  }

  const unpackedDir = path.join(cfg.cacheDir, "unpacked");
  const binaryPath = path.join(unpackedDir, cfg.binaryRelPath);
  if (fs.existsSync(binaryPath)) {
    const actual = sha256File(binaryPath);
    if (actual === cfg.binarySha256) return binaryPath;
    if (!allowDownload) {
      throw new Error(
        `Offline cache SHA-256 mismatch for ${binaryPath} (expected ${cfg.binarySha256}, got ${actual}). Re-run with --download to refresh pinned cache.`,
      );
    }
    fs.rmSync(unpackedDir, { recursive: true, force: true });
  }

  const archivePath = path.join(cfg.cacheDir, cfg.archiveName);
  const archiveValid =
    fs.existsSync(archivePath) && sha256File(archivePath) === cfg.archiveSha256;

  if (!archiveValid) {
    if (!allowDownload) {
      const reason = fs.existsSync(archivePath)
        ? `archive SHA-256 mismatch at ${archivePath}`
        : `missing cached binary at ${binaryPath} (and archive ${archivePath})`;
      throw new Error(
        `Offline fail-closed: ${reason}. Populate ~/.cache/linger-formal-verification/ or pass --download explicitly.`,
      );
    }
    fs.mkdirSync(cfg.cacheDir, { recursive: true });
    const response = await fetchImpl(cfg.archiveUrl);
    if (!response.ok) {
      throw new Error(
        `Failed to download ${cfg.archiveName}: ${response.status}`,
      );
    }
    const bytes = Buffer.from(await response.arrayBuffer());
    const actualArchive = createHash("sha256").update(bytes).digest("hex");
    if (actualArchive !== cfg.archiveSha256) {
      throw new Error(
        `${cfg.archiveName} SHA-256 mismatch: expected ${cfg.archiveSha256}, got ${actualArchive}`,
      );
    }
    const staged = `${archivePath}.${process.pid}.tmp`;
    fs.writeFileSync(staged, bytes);
    fs.renameSync(staged, archivePath);
  }

  fs.mkdirSync(unpackedDir, { recursive: true });
  const unzip = spawnSyncFormalProcess(
    ["unzip", "-q", "-o", archivePath, "-d", unpackedDir],
    { encoding: "utf8" },
  );
  if (unzip.status !== 0 || !fs.existsSync(binaryPath)) {
    throw new Error(
      `Failed to unpack ${cfg.archiveName}: ${unzip.stderr || unzip.stdout}`,
    );
  }
  if (cfg.executable) fs.chmodSync(binaryPath, 0o755);
  const actualBin = sha256File(binaryPath);
  if (actualBin !== cfg.binarySha256) {
    throw new Error(
      `${cfg.binaryRelPath} SHA-256 mismatch: expected ${cfg.binarySha256}, got ${actualBin}`,
    );
  }
  return binaryPath;
}

function resolvePaths(repoRoot = ROOT) {
  const quotamathDir = path.join(
    repoRoot,
    "apps/teamhub/internal/enterprise/inferencepool/quotamath",
  );
  const skillDir = path.join(
    repoRoot,
    ".agents/skills/inferencepool-quotamath-gobra",
  );
  return {
    repoRoot,
    quotamathDir,
    refuteDir: path.join(quotamathDir, "refute"),
    skillMdPath: path.join(skillDir, "SKILL.md"),
    mutationsPath: path.join(skillDir, "mutations.json"),
  };
}

function validateMutationsStatically(mutationsPath, coreByName) {
  const errors = [];
  if (!fs.existsSync(mutationsPath)) {
    return {
      mutations: [],
      errors: [`missing mutations manifest: ${mutationsPath}`],
    };
  }
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(mutationsPath, "utf8"));
  } catch (err) {
    return {
      mutations: [],
      errors: [`invalid JSON in mutations.json: ${err.message}`],
    };
  }
  if (manifest.schemaVersion !== 1 || !Array.isArray(manifest.mutations)) {
    return {
      mutations: [],
      errors: ["mutations.json requires schemaVersion 1 and a mutations array"],
    };
  }
  if (manifest.mutations.length < MIN_MUTANTS) {
    errors.push(
      `mutations.json has ${manifest.mutations.length} mutants, require >= ${MIN_MUTANTS}`,
    );
  }
  const seenIds = new Set();
  for (const mut of manifest.mutations) {
    if (!mut?.id || !MUTATION_ID_RE.test(mut.id)) {
      errors.push(`invalid mutation id: ${String(mut?.id)}`);
      continue;
    }
    if (seenIds.has(mut.id)) {
      errors.push(`duplicate mutation id: ${mut.id}`);
      continue;
    }
    seenIds.add(mut.id);
    if (typeof mut.expectedError !== "string" || !mut.expectedError.trim()) {
      errors.push(`mutation "${mut.id}" missing non-empty expectedError`);
    }
    const target = mut.targetFile ?? "quotamath.go";
    const baseText = coreByName.get(target);
    if (!baseText) {
      errors.push(`mutation "${mut.id}" targets unknown file "${target}"`);
      continue;
    }
    if (!Array.isArray(mut.replacements) || mut.replacements.length === 0) {
      errors.push(`mutation "${mut.id}" missing replacements`);
      continue;
    }
    for (const rep of mut.replacements) {
      if (
        normalizeLineEndings(rep?.find) === normalizeLineEndings(rep?.replace)
      ) {
        errors.push(`mutation "${mut.id}" contains a no-op replacement`);
      }
    }
    try {
      const mutated = applyMutationReplacements(baseText, mut);
      if (mutated === normalizeLineEndings(baseText)) {
        errors.push(`mutation "${mut.id}" produced no change`);
      }
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
  }
  return { mutations: manifest.mutations, errors };
}

/**
 * Runs the fast (< 0.5s, 0 network, 0 JVM/Z3) fail-closed static check used by
 * `formal-gate.mjs` and `--static-only`.
 */
export function runStaticCheck(repoRoot = ROOT) {
  const start = Date.now();
  const paths = resolvePaths(repoRoot);
  const failures = [];

  const requiredFiles = [
    path.join(paths.quotamathDir, "doc.go"),
    path.join(paths.quotamathDir, "quotamath.go"),
    path.join(paths.quotamathDir, "spot_proofs.go"),
    paths.mutationsPath,
    paths.skillMdPath,
  ];
  for (const file of requiredFiles) {
    if (!fs.existsSync(file) || fs.statSync(file).size === 0) {
      failures.push(
        `missing or empty required file: ${path.relative(repoRoot, file)}`,
      );
    }
  }
  if (!fs.existsSync(paths.refuteDir)) {
    failures.push(
      `missing refute directory: ${path.relative(repoRoot, paths.refuteDir)}`,
    );
  }
  if (failures.length > 0) {
    return {
      verdict: "FAIL",
      mode: "static-only",
      elapsedMs: Date.now() - start,
      failures,
    };
  }

  const coreFiles = ["doc.go", "quotamath.go", "spot_proofs.go"].map((f) =>
    path.join(paths.quotamathDir, f),
  );
  const refuteFiles = fs
    .readdirSync(paths.refuteDir)
    .filter((f) => f.endsWith(".go"))
    .sort()
    .map((f) => path.join(paths.refuteDir, f));
  if (refuteFiles.length === 0) {
    failures.push("no refuted twin .go files found under quotamath/refute/");
  }

  const coreByName = new Map();
  for (const file of coreFiles) {
    const content = fs.readFileSync(file, "utf8");
    coreByName.set(path.basename(file), content);
    failures.push(...scanGoFileSoundness(file, content, repoRoot));
  }

  const coreContracts = scanRequiredContracts(
    coreFiles[1],
    coreByName.get("quotamath.go"),
    "core",
    repoRoot,
  );
  failures.push(...coreContracts.violations);

  const spotContent = coreByName.get("spot_proofs.go");
  if (!/^\/\/go:build ignore\s*$/m.test(normalizeLineEndings(spotContent))) {
    failures.push("spot_proofs.go: missing '//go:build ignore' header");
  }
  const spotContracts = scanRequiredContracts(
    coreFiles[2],
    spotContent,
    "spot",
    repoRoot,
  );
  failures.push(...spotContracts.violations);

  const expectations = [];
  for (const file of refuteFiles) {
    const content = fs.readFileSync(file, "utf8");
    failures.push(...scanGoFileSoundness(file, content, repoRoot));
    const exp = parseRefuteExpectation(file, content, repoRoot);
    if (!exp.ok) failures.push(exp.error);
    else expectations.push(exp);
    const refContracts = scanRequiredContracts(
      file,
      content,
      "refute",
      repoRoot,
    );
    failures.push(...refContracts.violations);
  }

  const mutValidation = validateMutationsStatically(
    paths.mutationsPath,
    coreByName,
  );
  failures.push(...mutValidation.errors);

  return {
    verdict: failures.length === 0 ? "PASS" : "FAIL",
    mode: "static-only",
    elapsedMs: Date.now() - start,
    verifiedFiles: coreFiles.length + refuteFiles.length,
    exportedFunctions: coreContracts.functions.length,
    spots: spotContracts.functions.length,
    refutedTwins: expectations.length,
    mutants: mutValidation.mutations.length,
    coreFiles,
    refuteFiles,
    expectations,
    failures,
  };
}

async function runGobra(javaBin, gobraJar, z3Bin, inputFiles) {
  const start = Date.now();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "linger-gobra-tmp-"));
  try {
    const args = [
      javaBin,
      "-Xss128m",
      `-Djava.io.tmpdir=${tmpDir}`,
      "-cp",
      gobraJar,
      "viper.gobra.GobraRunner",
      "--z3Exe",
      z3Bin,
      "--overflow",
      "--noStreamErrors",
      "-i",
      ...inputFiles,
    ];
    const result = await spawnFormalProcess(args, {
      cwd: ROOT,
      timeoutMs: DEFAULT_TIMEOUT_MS,
    });
    return {
      exitCode: result.exitCode,
      timedOut: result.timedOut,
      spawnError: result.error,
      elapsedMs: Date.now() - start,
      parsed: parseGobraOutput(result.output),
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function runSingleVerificationPass(javaInfo, gobraJar, z3Bin) {
  const start = Date.now();
  const staticResult = runStaticCheck(ROOT);
  if (staticResult.verdict !== "PASS") {
    return {
      verdict: "FAIL",
      elapsedMs: Date.now() - start,
      failures: staticResult.failures,
    };
  }
  const { coreFiles, refuteFiles, expectations } = staticResult;
  const [mainRun, refuteRun] = await Promise.all([
    runGobra(javaInfo.bin, gobraJar, z3Bin, coreFiles),
    runGobra(javaInfo.bin, gobraJar, z3Bin, [
      coreFiles[0],
      coreFiles[1],
      ...refuteFiles,
    ]),
  ]);

  const failures = [];
  for (const err of checkGobraRunIntegrity(mainRun, {
    expectZeroErrors: true,
  })) {
    failures.push(`main+SPOT integrity failure: ${err}`);
  }
  for (const err of checkGobraRunIntegrity(refuteRun, {
    expectZeroErrors: false,
  })) {
    failures.push(`refute run integrity failure: ${err}`);
  }
  if (
    refuteRun.exitCode === 0 ||
    refuteRun.parsed.declaredErrorCount !== expectations.length
  ) {
    failures.push(
      `refuted twins count mismatch (exit=${refuteRun.exitCode}, got=${refuteRun.parsed.declaredErrorCount}, want=${expectations.length})`,
    );
  }
  for (const err of refuteRun.parsed.errors) {
    if (err.isSyntaxOrTypeError) {
      failures.push(
        `refuted twin syntax/type error in ${err.file}: ${err.message}`,
      );
    }
    if (err.isPreconditionError) {
      failures.push(
        `refuted twin precondition error in ${err.file}: ${err.message}`,
      );
    }
    if (
      path.basename(err.file) === "doc.go" ||
      path.basename(err.file) === "quotamath.go"
    ) {
      failures.push(
        `unexpected error in core file ${err.file}: ${err.message}`,
      );
    }
  }

  const refutedTwins = expectations.map((exp) => {
    const matches = refuteRun.parsed.errors.filter(
      (e) => path.basename(e.file) === exp.base,
    );
    const check =
      matches.length === 1
        ? matchAnchoredRefuteDiagnostic(matches[0], exp.expected)
        : {
            matched: false,
            reason: `expected exactly 1 diagnostic, got ${matches.length}`,
          };
    if (!check.matched) {
      failures.push(`refuted twin ${exp.base}: ${check.reason}`);
    }
    return {
      file: exp.base,
      expected: exp.expected,
      line: matches[0]?.line ?? null,
      matched: check.matched,
    };
  });

  return {
    verdict: failures.length === 0 ? "PASS" : "FAIL",
    elapsedMs: Date.now() - start,
    mainMs: mainRun.elapsedMs,
    refuteMs: refuteRun.elapsedMs,
    refutedTwins,
    failures,
  };
}

async function runMutationSuite(javaInfo, gobraJar, z3Bin) {
  const staticResult = runStaticCheck(ROOT);
  if (staticResult.verdict !== "PASS") {
    throw new Error(
      `Static precheck failed before mutation run: ${staticResult.failures.join("; ")}`,
    );
  }
  const manifest = JSON.parse(fs.readFileSync(MUTATIONS_PATH, "utf8"));
  const baseContents = new Map(
    staticResult.coreFiles.map((f) => [
      path.basename(f),
      fs.readFileSync(f, "utf8"),
    ]),
  );
  const concurrency = Math.min(4, Math.max(1, os.availableParallelism()));
  const results = new Array(manifest.mutations.length);
  let cursor = 0;

  async function worker() {
    while (cursor < manifest.mutations.length) {
      const idx = cursor;
      cursor += 1;
      const mut = manifest.mutations[idx];
      const workDir = fs.mkdtempSync(
        path.join(os.tmpdir(), "linger-gobra-mut-"),
      );
      try {
        const target = mut.targetFile ?? "quotamath.go";
        const mutatedFiles = [...baseContents.entries()].map(([name, text]) => {
          const outPath = path.join(workDir, name);
          fs.writeFileSync(
            outPath,
            name === target ? applyMutationReplacements(text, mut) : text,
            "utf8",
          );
          return outPath;
        });
        const run = await runGobra(javaInfo.bin, gobraJar, z3Bin, mutatedFiles);
        const verdict = classifyMutationRun(run, mut.expectedError);
        results[idx] = {
          id: mut.id,
          targetFile: target,
          expectedError: mut.expectedError,
          status: verdict.status,
          killed: verdict.killed,
          hardError: verdict.hardError,
          elapsedMs: run.elapsedMs,
          observedError: verdict.reason,
          ...(verdict.excerpt ? { excerpt: verdict.excerpt } : {}),
        };
      } finally {
        fs.rmSync(workDir, { recursive: true, force: true });
      }
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  const killed = results.filter((r) => r.killed).length;
  const hardErrors = results.filter((r) => r.hardError).length;
  return {
    total: results.length,
    killed,
    hardErrors,
    killRate: killed / results.length,
    results,
  };
}

function parseCliArgs(argv) {
  const opts = {
    staticOnly: false,
    mutate: false,
    allowDownload: false,
    runs: 1,
  };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--static-only") opts.staticOnly = true;
    else if (argv[i] === "--mutate") opts.mutate = true;
    else if (argv[i] === "--download") opts.allowDownload = true;
    else if (argv[i] === "--runs") {
      opts.runs = Number(argv[++i]);
      if (!Number.isInteger(opts.runs) || opts.runs < 1) {
        throw new Error("--runs must be a positive integer");
      }
    } else {
      throw new Error(`Unknown argument: ${argv[i]}`);
    }
  }
  return opts;
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.staticOnly) {
    const res = runStaticCheck(ROOT);
    const report = {
      verdict: res.verdict,
      mode: "static-only",
      elapsedMs: res.elapsedMs,
      verifiedFiles: res.verifiedFiles ?? 0,
      exportedFunctions: res.exportedFunctions ?? 0,
      spots: res.spots ?? 0,
      refutedTwins: res.refutedTwins ?? 0,
      mutants: res.mutants ?? 0,
      failures: res.failures,
    };
    if (res.verdict === "PASS") {
      console.log(
        `PASS gobra-static-gate files=${report.verifiedFiles} functions=${report.exportedFunctions} spots=${report.spots} refuted_twins=${report.refutedTwins} mutants=${report.mutants} elapsed=${report.elapsedMs}ms`,
      );
    } else {
      for (const f of res.failures) console.error(`FAIL: ${f}`);
    }
    console.log(`GOBRA_TRUST_GATE_REPORT ${JSON.stringify(report)}`);
    if (res.verdict !== "PASS") process.exit(1);
    return;
  }

  const javaInfo = resolveJava21();
  const gobraJar = await ensureCachedBinary(
    {
      envKey: "GOBRA_JAR",
      cacheDir: path.join(CACHE_ROOT, `gobra-${GOBRA_VERSION}`),
      archiveName: "GobraToolsLinux.zip",
      archiveUrl: GOBRA_ARCHIVE_URL,
      archiveSha256: GOBRA_ARCHIVE_SHA256,
      binaryRelPath: "server/server.jar",
      binarySha256: GOBRA_JAR_SHA256,
    },
    { allowDownload: opts.allowDownload },
  );
  const z3Bin = await ensureCachedBinary(
    {
      envKey: "Z3_EXE",
      cacheDir: path.join(CACHE_ROOT, `z3-${Z3_VERSION}`),
      archiveName: `z3-${Z3_VERSION}-x64-glibc-2.35.zip`,
      archiveUrl: Z3_ARCHIVE_URL,
      archiveSha256: Z3_ARCHIVE_SHA256,
      binaryRelPath: `z3-${Z3_VERSION}-x64-glibc-2.35/bin/z3`,
      binarySha256: Z3_BIN_SHA256,
      executable: true,
    },
    { allowDownload: opts.allowDownload },
  );

  const runResults = [];
  for (let r = 1; r <= opts.runs; r += 1) {
    const pass = await runSingleVerificationPass(javaInfo, gobraJar, z3Bin);
    runResults.push(pass);
    const refOk = pass.refutedTwins?.filter((t) => t.matched).length ?? 0;
    console.log(
      `RUN ${r}/${opts.runs} ${pass.verdict} total=${pass.elapsedMs}ms main=${pass.mainMs ?? 0}ms refute=${pass.refuteMs ?? 0}ms refuted=${refOk}/${pass.refutedTwins?.length ?? 0}`,
    );
    if (pass.verdict !== "PASS") {
      for (const f of pass.failures ?? []) console.error(`FAIL: ${f}`);
      process.exit(1);
    }
  }

  let mutationReport = null;
  if (opts.mutate) {
    mutationReport = await runMutationSuite(javaInfo, gobraJar, z3Bin);
    for (const entry of mutationReport.results) {
      console.log(
        `${entry.status} ${entry.id} (${entry.elapsedMs}ms) -> ${entry.observedError}`,
      );
      if (entry.hardError && entry.excerpt) {
        console.error(`  excerpt: ${entry.excerpt}`);
      }
    }
    console.log(
      `Killed ${mutationReport.killed}/${mutationReport.total} mutations (${mutationReport.hardErrors} hard error(s)).`,
    );
  }

  const allOk =
    runResults.every((r) => r.verdict === "PASS") &&
    (!mutationReport ||
      (mutationReport.killed === mutationReport.total &&
        mutationReport.hardErrors === 0));
  const report = {
    verdict: allOk ? "PASS" : "FAIL",
    mode: "full",
    gobraVersion: GOBRA_VERSION,
    gobraJarSha256: GOBRA_JAR_SHA256,
    z3Version: Z3_VERSION,
    z3BinSha256: Z3_BIN_SHA256,
    javaMajor: javaInfo.major,
    runs: runResults.map(({ verdict, elapsedMs, mainMs, refuteMs }) => ({
      verdict,
      elapsedMs,
      mainMs,
      refuteMs,
    })),
    refutedTwins: runResults[0]?.refutedTwins ?? [],
    mutations: mutationReport,
  };
  console.log(`GOBRA_TRUST_GATE_REPORT ${JSON.stringify(report)}`);
  if (report.verdict !== "PASS") process.exit(1);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((err) => {
    console.error(`ERROR ${err instanceof Error ? err.message : String(err)}`);
    process.exit(2);
  });
}
