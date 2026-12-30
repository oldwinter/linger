#!/usr/bin/env node
// LingerX-native fail-closed Go Gobra proof & mutation trust gate.
// Inspired by githubnext/pdd-kit (MIT)
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  spawnFormalProcess,
  spawnSyncFormalProcess,
} from "./process-spawn.mjs";
import {
  applyMutationReplacements,
  normalizeLineEndings,
} from "./tlc-mutations.mjs";

const ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const QUOTAMATH_DIR = path.join(
  ROOT,
  "apps/teamhub/internal/enterprise/inferencepool/quotamath",
);
const REFUTE_DIR = path.join(QUOTAMATH_DIR, "refute");
const MUTATIONS_PATH = path.join(
  ROOT,
  ".agents/skills/inferencepool-quotamath-gobra/mutations.json",
);
const CACHE_ROOT = path.join(
  os.homedir(),
  ".cache",
  "linger-formal-verification",
);
const ANSI_ESCAPE_RE = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");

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
    if (where.status === 0 && where.stdout?.trim())
      candidates.push(where.stdout.trim());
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

async function ensureCachedBinary(cfg) {
  const envPath = process.env[cfg.envKey];
  if (envPath) {
    if (!fs.existsSync(envPath))
      throw new Error(`${cfg.envKey} does not exist: ${envPath}`);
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
    if (sha256File(binaryPath) === cfg.binarySha256) return binaryPath;
    fs.rmSync(unpackedDir, { recursive: true, force: true });
  }
  fs.mkdirSync(cfg.cacheDir, { recursive: true });
  const archivePath = path.join(cfg.cacheDir, cfg.archiveName);
  if (
    !fs.existsSync(archivePath) ||
    sha256File(archivePath) !== cfg.archiveSha256
  ) {
    const response = await fetch(cfg.archiveUrl);
    if (!response.ok)
      throw new Error(
        `Failed to download ${cfg.archiveName}: ${response.status}`,
      );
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

function splitGoCodeAndGobraSpecs(source) {
  const text = normalizeLineEndings(source);
  let code = "";
  let specs = "";
  for (let i = 0; i < text.length; ) {
    const ch = text[i];
    const next = text[i + 1];
    if (ch === "/" && next === "/") {
      const end = text.indexOf("\n", i);
      const line = end === -1 ? text.slice(i) : text.slice(i, end);
      if (line.startsWith("//@")) specs += `${line.slice(3)}\n`;
      code += "\n";
      i = end === -1 ? text.length : end + 1;
    } else if (ch === "/" && next === "*") {
      const close = text.indexOf("*/", i + 2);
      const end = close === -1 ? text.length : close + 2;
      const block = text.slice(i, end);
      if (block.startsWith("/*@")) {
        const inner = block.endsWith("@*/")
          ? block.slice(3, -3)
          : block.slice(3);
        specs += `${inner}\n`;
      }
      code += " ";
      i = end;
    } else if (ch === '"' || ch === "'" || ch === "`") {
      code += " ";
      i += 1;
      while (i < text.length && text[i] !== ch)
        i += ch !== "`" && text[i] === "\\" ? 2 : 1;
      i += 1;
    } else {
      code += ch;
      i += 1;
    }
  }
  return { code, specs };
}

export function scanGoFileSoundness(filePath, content) {
  const violations = [];
  const raw = normalizeLineEndings(content);
  const { code, specs } = splitGoCodeAndGobraSpecs(raw);
  const label = path.relative(ROOT, filePath);
  const codeRules = [
    [/\bimport\b/, "forbidden import in verified Go file"],
    [/\bunsafe\b/, "forbidden unsafe reference"],
    [/\bfloat(?:32|64)\b/, "forbidden floating-point type"],
    [/\binterface\b/, "forbidden interface type"],
    [
      /\btype\s+[A-Za-z_]\w*\s*=?\s*(?:u?int(?:8|16|32|64)?|uintptr|byte|rune)\b/,
      "forbidden named integer type",
    ],
  ];
  for (const [re, msg] of codeRules)
    if (re.test(code)) violations.push(`${label}: ${msg}`);
  if (/^\/\/\s*(?:#cgo|go:linkname)\b/m.test(raw))
    violations.push(`${label}: forbidden cgo/linkname directive`);

  const specRules = [
    [/\bassume\b/, "forbidden Gobra assume escape"],
    [/\binhale\b/, "forbidden Gobra inhale escape"],
    [/\bdecreases\s+_(?:\b|$)/, "forbidden wildcard decreases _ escape"],
    [/\boutline\b/, "forbidden Gobra outline escape"],
    [
      /\bunsafe\b|\bfloat(?:32|64)\b|\binterface\b/,
      "forbidden unsafe/float/interface in Gobra spec",
    ],
  ];
  for (const [re, msg] of specRules)
    if (re.test(specs)) violations.push(`${label}: ${msg}`);

  const hasTrustedSpec = /\btrusted\b/.test(specs);
  const hasTrustedComment = /\/\/\s*TRUSTED:/.test(raw);
  if (hasTrustedSpec && !hasTrustedComment)
    violations.push(`${label}: MISSING // TRUSTED:`);
  else if (!hasTrustedSpec && hasTrustedComment)
    violations.push(`${label}: STRAY // TRUSTED:`);
  else if (hasTrustedSpec && hasTrustedComment)
    violations.push(`${label}: forbidden // TRUSTED: escape`);
  return violations;
}

export function parseGobraOutput(output) {
  const normalized = normalizeLineEndings(output).replace(ANSI_ESCAPE_RE, "");
  const countMatch = /Gobra found (\d+) errors?\./.exec(normalized);
  const declaredErrorCount = countMatch ? Number(countMatch[1]) : null;
  const errors = [];
  const lines = normalized.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const match = /^\s*(?:Error at:\s*)?<([^:>]+):(\d+):(\d+)>\s*(.+)$/.exec(
      lines[i],
    );
    if (!match) continue;
    const nextLine = i + 1 < lines.length ? lines[i + 1].trim() : "";
    const detail = /^(?:Assertion|Expression)\s+/.test(nextLine)
      ? ` ${nextLine}`
      : "";
    const message = `${match[4].trim()}${detail}`;
    errors.push({
      file: match[1],
      line: Number(match[2]),
      column: Number(match[3]),
      message,
      isSyntaxOrTypeError:
        /:error:|syntax error|type-checking|unknown identifier/i.test(message),
    });
  }
  const hasInternalCrash =
    /Exception in thread|StackOverflowError|OutOfMemoryError|AssertionError/.test(
      normalized,
    );
  return { declaredErrorCount, errors, hasInternalCrash, raw: normalized };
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
      elapsedMs: Date.now() - start,
      parsed: parseGobraOutput(result.output),
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function collectVerifiedFiles() {
  const coreFiles = ["doc.go", "quotamath.go", "spot_proofs.go"].map((f) =>
    path.join(QUOTAMATH_DIR, f),
  );
  const refuteFiles = fs
    .readdirSync(REFUTE_DIR)
    .filter((f) => f.endsWith(".go"))
    .sort()
    .map((f) => path.join(REFUTE_DIR, f));
  if (refuteFiles.length === 0)
    throw new Error(`No refuted twin files found in ${REFUTE_DIR}`);
  return { coreFiles, refuteFiles };
}

async function runSingleVerificationPass(javaInfo, gobraJar, z3Bin) {
  const start = Date.now();
  const { coreFiles, refuteFiles } = collectVerifiedFiles();
  const soundnessViolations = [...coreFiles, ...refuteFiles].flatMap((f) =>
    scanGoFileSoundness(f, fs.readFileSync(f, "utf8")),
  );
  if (soundnessViolations.length > 0) {
    return {
      verdict: "FAIL",
      soundnessViolations,
      failures: soundnessViolations,
      elapsedMs: Date.now() - start,
    };
  }
  const expectations = refuteFiles.map((filePath) => {
    const match = /^\/\/\s*EXPECT_GOBRA_ERROR:\s*(.+)$/m.exec(
      normalizeLineEndings(fs.readFileSync(filePath, "utf8")),
    );
    if (!match)
      throw new Error(
        `Refuted twin missing // EXPECT_GOBRA_ERROR: directive: ${filePath}`,
      );
    return {
      filePath,
      base: path.basename(filePath),
      expected: match[1].trim(),
    };
  });
  const [mainRun, refuteRun] = await Promise.all([
    runGobra(javaInfo.bin, gobraJar, z3Bin, coreFiles),
    runGobra(javaInfo.bin, gobraJar, z3Bin, [
      coreFiles[0],
      coreFiles[1],
      ...refuteFiles,
    ]),
  ]);

  const failures = [];
  if (
    mainRun.exitCode !== 0 ||
    mainRun.timedOut ||
    mainRun.parsed.declaredErrorCount !== 0 ||
    mainRun.parsed.errors.length !== 0 ||
    mainRun.parsed.hasInternalCrash
  ) {
    failures.push(
      `main+SPOT verification failed (exit=${mainRun.exitCode}, errors=${mainRun.parsed.declaredErrorCount})`,
    );
  }
  if (
    refuteRun.exitCode === 0 ||
    refuteRun.timedOut ||
    refuteRun.parsed.hasInternalCrash ||
    refuteRun.parsed.declaredErrorCount !== expectations.length
  ) {
    failures.push(
      `refuted twins count mismatch (exit=${refuteRun.exitCode}, got=${refuteRun.parsed.declaredErrorCount}, want=${expectations.length})`,
    );
  }
  for (const err of refuteRun.parsed.errors) {
    if (err.isSyntaxOrTypeError)
      failures.push(
        `refuted twin syntax/type error in ${err.file}: ${err.message}`,
      );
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
    const matched =
      matches.length === 1 &&
      !matches[0].isSyntaxOrTypeError &&
      matches[0].message.includes(exp.expected);
    if (!matched)
      failures.push(
        `refuted twin ${exp.base} did not fail with "${exp.expected}" (got ${matches.length})`,
      );
    return {
      file: exp.base,
      expected: exp.expected,
      line: matches[0]?.line ?? null,
      matched,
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
  const manifest = JSON.parse(fs.readFileSync(MUTATIONS_PATH, "utf8"));
  if (
    manifest.schemaVersion !== 1 ||
    !Array.isArray(manifest.mutations) ||
    manifest.mutations.length < MIN_MUTANTS
  ) {
    throw new Error(
      `Invalid mutations manifest (${MUTATIONS_PATH}): need schemaVersion 1 and >= ${MIN_MUTANTS} mutants`,
    );
  }
  const { coreFiles } = collectVerifiedFiles();
  const baseContents = new Map(
    coreFiles.map((f) => [path.basename(f), fs.readFileSync(f, "utf8")]),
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
        if (!baseContents.has(target))
          throw new Error(`Unknown mutation targetFile: ${target}`);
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
        const killed =
          run.exitCode !== 0 &&
          !run.timedOut &&
          !run.parsed.hasInternalCrash &&
          run.parsed.errors.length > 0 &&
          run.parsed.errors.every((e) => !e.isSyntaxOrTypeError) &&
          run.parsed.errors.some((e) => e.message.includes(mut.expectedError));
        results[idx] = {
          id: mut.id,
          targetFile: target,
          expectedError: mut.expectedError,
          killed,
          elapsedMs: run.elapsedMs,
          observedError: run.parsed.errors[0]?.message ?? "NO_ERROR",
        };
      } finally {
        fs.rmSync(workDir, { recursive: true, force: true });
      }
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  const killed = results.filter((r) => r.killed).length;
  return {
    total: results.length,
    killed,
    killRate: killed / results.length,
    results,
  };
}

async function main() {
  const argv = process.argv.slice(2);
  let mutate = false;
  let runs = 1;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--mutate") mutate = true;
    else if (argv[i] === "--runs") {
      runs = Number(argv[++i]);
      if (!Number.isInteger(runs) || runs < 1)
        throw new Error("--runs must be a positive integer");
    } else throw new Error(`Unknown argument: ${argv[i]}`);
  }
  const javaInfo = resolveJava21();
  const gobraJar = await ensureCachedBinary({
    envKey: "GOBRA_JAR",
    cacheDir: path.join(CACHE_ROOT, `gobra-${GOBRA_VERSION}`),
    archiveName: "GobraToolsLinux.zip",
    archiveUrl: GOBRA_ARCHIVE_URL,
    archiveSha256: GOBRA_ARCHIVE_SHA256,
    binaryRelPath: "server/server.jar",
    binarySha256: GOBRA_JAR_SHA256,
  });
  const z3Bin = await ensureCachedBinary({
    envKey: "Z3_EXE",
    cacheDir: path.join(CACHE_ROOT, `z3-${Z3_VERSION}`),
    archiveName: `z3-${Z3_VERSION}-x64-glibc-2.35.zip`,
    archiveUrl: Z3_ARCHIVE_URL,
    archiveSha256: Z3_ARCHIVE_SHA256,
    binaryRelPath: `z3-${Z3_VERSION}-x64-glibc-2.35/bin/z3`,
    binarySha256: Z3_BIN_SHA256,
    executable: true,
  });

  const runResults = [];
  for (let r = 1; r <= runs; r += 1) {
    const pass = await runSingleVerificationPass(javaInfo, gobraJar, z3Bin);
    runResults.push(pass);
    const refOk = pass.refutedTwins?.filter((t) => t.matched).length ?? 0;
    console.log(
      `RUN ${r}/${runs} ${pass.verdict} total=${pass.elapsedMs}ms main=${pass.mainMs ?? 0}ms refute=${pass.refuteMs ?? 0}ms refuted=${refOk}/${pass.refutedTwins?.length ?? 0}`,
    );
    if (pass.verdict !== "PASS") {
      for (const failure of pass.failures ?? [])
        console.error(`FAIL: ${failure}`);
      process.exit(1);
    }
  }
  let mutationReport = null;
  if (mutate) {
    mutationReport = await runMutationSuite(javaInfo, gobraJar, z3Bin);
    for (const entry of mutationReport.results) {
      console.log(
        `${entry.killed ? "KILLED" : "SURVIVED"} ${entry.id} (${entry.elapsedMs}ms) -> ${entry.observedError}`,
      );
    }
    console.log(
      `Killed ${mutationReport.killed}/${mutationReport.total} mutations.`,
    );
  }
  const report = {
    verdict:
      runResults.every((r) => r.verdict === "PASS") &&
      (!mutationReport || mutationReport.killed === mutationReport.total)
        ? "PASS"
        : "FAIL",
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
