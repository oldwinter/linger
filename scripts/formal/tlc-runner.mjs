// Inspired by githubnext/pdd-kit (MIT)
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  buildBaseConfig,
  classifyTlcOutcome,
  compareCoverageActions,
  configGaps,
  findZeroHitActions,
  parseTlcConfig,
} from "./tlc-rules.mjs";

export const TLC_VERSION = "1.7.4";
export const TLC_URL = `https://github.com/tlaplus/tlaplus/releases/download/v${TLC_VERSION}/tla2tools.jar`;
export const TLC_SHA256 =
  "936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88";
export const CACHE_JAR = path.join(
  os.homedir(),
  ".cache",
  "linger-formal-verification",
  `tla2tools-${TLC_VERSION}.jar`,
);
const FORMAL_MANIFEST_PATH = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "formal-gate.manifest.json",
);
const JAVA_FALLBACK_TOOL = "java@temurin-25";
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;
const DEFAULT_TLC_TIMEOUT_MS = 300_000;
const MUTATION_ID_PATTERN = /^[A-Za-z0-9_-]+$/;
const RETRYABLE_CACHE_ERROR_CODES = new Set(["ENOENT", "EPERM"]);

function sha256File(filePath) {
  const hash = createHash("sha256");
  hash.update(fs.readFileSync(filePath));
  return hash.digest("hex");
}

function isRetryableCacheError(error) {
  return (
    Boolean(error) &&
    typeof error === "object" &&
    RETRYABLE_CACHE_ERROR_CODES.has(error.code)
  );
}

export async function ensureTlcJar() {
  const envJar = process.env.TLA2TOOLS;
  if (envJar) {
    if (!fs.existsSync(envJar)) {
      throw new Error(`TLA2TOOLS does not exist: ${envJar}`);
    }
    if (sha256File(envJar) !== TLC_SHA256) {
      throw new Error("TLA2TOOLS checksum mismatch");
    }
    return envJar;
  }

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      if (fs.existsSync(CACHE_JAR)) {
        const actual = sha256File(CACHE_JAR);
        if (actual === TLC_SHA256) {
          return CACHE_JAR;
        }
        fs.rmSync(CACHE_JAR, { force: true });
      }
      fs.mkdirSync(path.dirname(CACHE_JAR), { recursive: true });
      const response = await fetch(TLC_URL);
      if (!response.ok) {
        throw new Error(
          `Failed to download tla2tools.jar (${response.status} ${response.statusText})`,
        );
      }
      const bytes = Buffer.from(await response.arrayBuffer());
      const actual = createHash("sha256").update(bytes).digest("hex");
      if (actual !== TLC_SHA256) {
        throw new Error(
          `Downloaded tla2tools.jar checksum mismatch: expected ${TLC_SHA256}, got ${actual}`,
        );
      }
      const staged = `${CACHE_JAR}.${process.pid}.${Date.now()}.${attempt}.tmp`;
      fs.writeFileSync(staged, bytes);
      try {
        fs.renameSync(staged, CACHE_JAR);
      } finally {
        fs.rmSync(staged, { force: true });
      }
      if (sha256File(CACHE_JAR) !== TLC_SHA256) {
        throw new Error(
          `Cached tla2tools.jar checksum mismatch after rename: ${CACHE_JAR}`,
        );
      }
      return CACHE_JAR;
    } catch (error) {
      if (attempt === 0 && isRetryableCacheError(error)) {
        continue;
      }
      throw error;
    }
  }

  throw new Error(`Unable to prepare cached tla2tools.jar at ${CACHE_JAR}`);
}

export function loadExpectedActionsFromManifest(
  modelId,
  manifestPath = FORMAL_MANIFEST_PATH,
) {
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  const entry = manifest.models?.find((model) => model.id === modelId);
  if (!entry) {
    throw new Error(
      `Model "${modelId}" not found in formal gate manifest (${manifestPath})`,
    );
  }
  if (
    !Array.isArray(entry.expectedActions) ||
    entry.expectedActions.length === 0
  ) {
    throw new Error(
      `Model "${modelId}" is missing a non-empty expectedActions array in ${manifestPath}`,
    );
  }
  return entry.expectedActions;
}

// TLC 1.7.4 exits 1 for -h, including on a working JVM. The actual model run verifies the classpath.
function canRunJava(javaBin) {
  const probe = spawnSync(javaBin, ["-version"], {
    encoding: "utf8",
    windowsHide: true,
  });
  return probe.error === undefined && probe.status === 0;
}

export function resolveJavaBinary() {
  if (process.env.JAVA) {
    if (canRunJava(process.env.JAVA)) {
      return process.env.JAVA;
    }
    throw new Error(
      `JAVA (${process.env.JAVA}) cannot run tla2tools.jar v${TLC_VERSION}`,
    );
  }
  if (canRunJava("java")) {
    return "java";
  }
  const where = spawnSync(
    "mise",
    ["which", "java", "--tool", JAVA_FALLBACK_TOOL],
    { encoding: "utf8", windowsHide: true },
  );
  if (where.status === 0 && where.stdout.trim()) {
    const miseJava = where.stdout.trim();
    if (canRunJava(miseJava)) {
      return miseJava;
    }
  }
  const install = spawnSync("mise", ["install", JAVA_FALLBACK_TOOL], {
    encoding: "utf8",
    windowsHide: true,
  });
  if (install.status !== 0) {
    throw new Error(
      `Java cannot run tla2tools.jar v${TLC_VERSION}, and mise install ${JAVA_FALLBACK_TOOL} failed:\n${install.stderr || install.stdout}`,
    );
  }
  const installedWhere = spawnSync(
    "mise",
    ["which", "java", "--tool", JAVA_FALLBACK_TOOL],
    { encoding: "utf8", windowsHide: true },
  );
  if (installedWhere.status !== 0 || !installedWhere.stdout.trim()) {
    throw new Error(`Cannot locate installed ${JAVA_FALLBACK_TOOL} binary`);
  }
  return installedWhere.stdout.trim();
}

export function extractTrace(tlcOutput) {
  const lines = String(tlcOutput ?? "").split(/\r?\n/);
  const start = lines.findIndex((line) => /^Error: /.test(line));
  if (start === -1) return [];
  const end = lines.findIndex(
    (line, idx) =>
      idx > start &&
      (/^\d+ states generated/.test(line) ||
        /^Finished (?:in |checking temporal properties)/.test(line) ||
        /^The coverage statistics at\b/.test(line)),
  );
  const slice = lines.slice(start, end === -1 ? lines.length : end);
  const steps = [];
  let current = null;
  for (const line of slice) {
    const header = /^State (\d+): <(.+)>$/.exec(line);
    if (header) {
      if (current) steps.push(current);
      current = { step: Number(header[1]), label: header[2], lines: [] };
      continue;
    }
    if (current && line.startsWith("/\\ ")) {
      current.lines.push(line);
    } else if (
      current &&
      current.lines.length === 0 &&
      /^[A-Za-z0-9_]+\s+=\s+/.test(line)
    ) {
      current.lines.push(`/\\ ${line}`);
    } else if (
      current &&
      line.trim() !== "" &&
      !/^Error:|^The behavior|^The following behavior|^Back to state/.test(line)
    ) {
      if (current.lines.length > 0) {
        current.lines[current.lines.length - 1] += ` ${line.trim()}`;
      }
    }
  }
  if (current) steps.push(current);
  return steps;
}

export function formatTrace(steps) {
  const out = [];
  let previousFields = new Map();
  for (const step of steps) {
    const fields = new Map();
    const changed = [];
    for (const line of step.lines) {
      const match = /^\/\\\s+(\S+)\s+=\s+(.+)$/.exec(line);
      if (!match) {
        changed.push(line);
        continue;
      }
      const [, key, value] = match;
      fields.set(key, value);
      if (previousFields.get(key) !== value) {
        changed.push(`${key} = ${value}`);
      }
    }
    out.push(`  Step ${step.step}: ${step.label}`);
    for (const item of changed) {
      out.push(`    ${item}`);
    }
    previousFields = fields;
  }
  return out.join("\n");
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

export function runTlcProcess({
  javaBin,
  jarPath,
  workDir,
  moduleName,
  cfgContent,
  runName,
  coverage = false,
  timeoutMs = DEFAULT_TLC_TIMEOUT_MS,
}) {
  const cfgPath = path.join(workDir, `${runName}.cfg`);
  const metaDir = path.join(workDir, `${runName}-meta`);
  const tmpDir = path.join(workDir, `${runName}-tmp`);
  fs.mkdirSync(tmpDir, { recursive: true });
  fs.writeFileSync(cfgPath, cfgContent);

  const args = [
    "-XX:+UseParallelGC",
    `-Djava.io.tmpdir=${tmpDir}`,
    "-cp",
    jarPath,
    "tlc2.TLC",
    "-workers",
    "1",
    "-fp",
    "0",
    "-lncheck",
    "final",
    ...(coverage ? ["-coverage", "0"] : []),
    "-config",
    cfgPath,
    "-metadir",
    metaDir,
    moduleName,
  ];

  return new Promise((resolve) => {
    const child = spawn(javaBin, args, {
      cwd: workDir,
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
    child.on("error", (error) => {
      spawnError = error;
    });
    child.on("close", (code) => {
      if (timer) clearTimeout(timer);
      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      const stderr = Buffer.concat(stderrChunks).toString("utf8");
      resolve({
        stdout,
        stderr: spawnError
          ? `${stderr}\nError: ${spawnError.message}`.trim()
          : stderr,
        exitCode: code,
        timedOut,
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

export function buildCombinedConfig(parsedConfig) {
  const parts = [buildBaseConfig(parsedConfig).trimEnd()];
  for (const inv of parsedConfig.invariants) {
    parts.push(`INVARIANT ${inv}`);
  }
  for (const prop of parsedConfig.properties) {
    parts.push(`PROPERTY ${prop}`);
  }
  parts.push(`CHECK_DEADLOCK ${parsedConfig.checkDeadlock ? "TRUE" : "FALSE"}`);
  return `${parts.filter(Boolean).join("\n")}\n`;
}

function buildTargetedCheckConfig(parsedConfig, checkName) {
  const base = buildBaseConfig(parsedConfig);
  if (checkName === "NoDeadlock") {
    return `${base}CHECK_DEADLOCK TRUE\n`;
  }
  if (parsedConfig.properties.includes(checkName)) {
    return `${base}PROPERTY ${checkName}\nCHECK_DEADLOCK FALSE\n`;
  }
  return `${base}INVARIANT ${checkName}\nCHECK_DEADLOCK FALSE\n`;
}

export function validateMutationsManifest(manifest, parsedConfig) {
  const errors = [];
  if (!manifest || typeof manifest !== "object") {
    return ["mutations manifest must be a JSON object"];
  }
  if (manifest.schemaVersion !== 1) {
    errors.push(
      `unsupported mutations schemaVersion: ${manifest.schemaVersion}`,
    );
  }
  if (!Array.isArray(manifest.mutations) || manifest.mutations.length === 0) {
    errors.push("mutations manifest must contain a non-empty mutations array");
    return errors;
  }

  const enabledChecks = new Set();
  if (parsedConfig) {
    if (parsedConfig.checkDeadlock) enabledChecks.add("NoDeadlock");
    for (const inv of parsedConfig.invariants) enabledChecks.add(inv);
    for (const prop of parsedConfig.properties) enabledChecks.add(prop);
  }

  const seenIds = new Set();
  let defaultCount = 0;

  for (const [index, mutation] of manifest.mutations.entries()) {
    const label = mutation?.id
      ? `mutation "${mutation.id}"`
      : `mutations[${index}]`;
    if (!mutation || typeof mutation !== "object") {
      errors.push(`${label} must be an object`);
      continue;
    }
    if (typeof mutation.id !== "string" || !mutation.id.trim()) {
      errors.push(`${label} requires a non-empty string id`);
    } else if (!MUTATION_ID_PATTERN.test(mutation.id)) {
      errors.push(
        `${label} id must match /^[A-Za-z0-9_-]+$/ to prevent workdir collisions`,
      );
    } else if (seenIds.has(mutation.id)) {
      errors.push(`duplicate mutation id "${mutation.id}"`);
    } else {
      seenIds.add(mutation.id);
    }
    if (
      typeof mutation.description !== "string" ||
      !mutation.description.trim()
    ) {
      errors.push(`${label} requires a non-empty string description`);
    }
    if (
      typeof mutation.expectedViolation !== "string" ||
      !mutation.expectedViolation.trim()
    ) {
      errors.push(`${label} requires a non-empty string expectedViolation`);
    } else if (parsedConfig && !enabledChecks.has(mutation.expectedViolation)) {
      errors.push(
        `${label} targets "${mutation.expectedViolation}", which is not enabled in the model .cfg`,
      );
    }
    if (mutation.defaultCounterexample === true) {
      defaultCount += 1;
    }
    if (
      mutation.expectedTraceActions !== undefined &&
      (!Array.isArray(mutation.expectedTraceActions) ||
        mutation.expectedTraceActions.some(
          (action) => typeof action !== "string" || !action.trim(),
        ))
    ) {
      errors.push(
        `${label} expectedTraceActions must be an array of non-empty strings`,
      );
    }
    if (
      mutation.expectedTraceActionSequence !== undefined &&
      (!Array.isArray(mutation.expectedTraceActionSequence) ||
        mutation.expectedTraceActionSequence.length === 0 ||
        mutation.expectedTraceActionSequence.some(
          (action) => typeof action !== "string" || !action.trim(),
        ))
    ) {
      errors.push(
        `${label} expectedTraceActionSequence must be a non-empty array of non-empty strings`,
      );
    }
    if (
      !Array.isArray(mutation.replacements) ||
      mutation.replacements.length === 0
    ) {
      errors.push(`${label} requires a non-empty replacements array`);
      continue;
    }
    for (const [repIndex, rep] of mutation.replacements.entries()) {
      if (!rep || typeof rep !== "object") {
        errors.push(`${label}.replacements[${repIndex}] must be an object`);
        continue;
      }
      if (typeof rep.find !== "string" || rep.find.length === 0) {
        errors.push(
          `${label}.replacements[${repIndex}] requires a non-empty string find`,
        );
      }
      if (typeof rep.replace !== "string") {
        errors.push(
          `${label}.replacements[${repIndex}] requires a string replace`,
        );
      }
      if (typeof rep.find === "string" && rep.find === rep.replace) {
        errors.push(
          `${label}.replacements[${repIndex}] is a no-op (find === replace)`,
        );
      }
    }
  }

  if (defaultCount > 1) {
    errors.push(
      `mutations manifest has ${defaultCount} defaultCounterexample entries (expected at most 1)`,
    );
  }

  return errors;
}

export function applyMutationReplacements(specText, mutation) {
  let mutated = specText;
  for (const [index, rep] of mutation.replacements.entries()) {
    const parts = mutated.split(rep.find);
    const occurrences = parts.length - 1;
    if (occurrences !== 1) {
      throw new Error(
        `Mutation "${mutation.id}" replacement[${index}] matched ${occurrences} time(s) (expected exactly 1)`,
      );
    }
    mutated = `${parts[0]}${rep.replace}${parts[1]}`;
  }
  return mutated;
}

/**
 * Checks whether expectedSequence appears as an ordered subsequence (preserving
 * chronological order and multiplicity of repeated actions) in traceActions.
 */
export function matchOrderedActionSubsequence(traceActions, expectedSequence) {
  let cursor = 0;
  for (const action of traceActions) {
    if (
      cursor < expectedSequence.length &&
      action === expectedSequence[cursor]
    ) {
      cursor += 1;
    }
  }
  if (cursor === expectedSequence.length) {
    return { ok: true, matchedCount: cursor, remaining: [] };
  }
  return {
    ok: false,
    matchedCount: cursor,
    remaining: expectedSequence.slice(cursor),
  };
}

async function runSingleMutation({
  javaBin,
  jarPath,
  specText,
  parsedConfig,
  moduleName,
  mutation,
  parentWorkDir,
  timeoutMs,
}) {
  const mutDir = path.join(parentWorkDir, `mut-${mutation.id}`);
  fs.mkdirSync(mutDir, { recursive: true });

  let mutatedSpec;
  try {
    mutatedSpec = applyMutationReplacements(specText, mutation);
  } catch (error) {
    return {
      id: mutation.id,
      expectedViolation: mutation.expectedViolation,
      killed: false,
      hardError: true,
      reason: error instanceof Error ? error.message : String(error),
      trace: [],
      output: "",
    };
  }

  fs.writeFileSync(path.join(mutDir, `${moduleName}.tla`), mutatedSpec);
  const cfgContent = buildTargetedCheckConfig(
    parsedConfig,
    mutation.expectedViolation,
  );
  const targetParsed = parseTlcConfig(cfgContent);
  const run = await runTlcProcess({
    javaBin,
    jarPath,
    workDir: mutDir,
    moduleName,
    cfgContent,
    runName: mutation.id,
    coverage: false,
    timeoutMs,
  });
  const outcome = classifyTlcOutcome({
    stdout: run.stdout,
    stderr: run.stderr,
    exitCode: run.exitCode,
    timedOut: run.timedOut,
    parsedConfig: targetParsed,
    noWarning: false,
  });
  const output = `${run.stdout}${run.stderr}`;
  const trace = extractTrace(output);

  if (outcome.verdict !== "COUNTEREXAMPLE") {
    const detail =
      outcome.verdict === "ERROR"
        ? outcome.errorLines.join("; ") || `TLC exit ${outcome.exitCode}`
        : outcome.verdict === "UNCHECKED"
          ? outcome.uncheckedReasons.join(", ")
          : "mutation passed without violating expected check";
    return {
      id: mutation.id,
      expectedViolation: mutation.expectedViolation,
      verdict: outcome.verdict,
      killed: false,
      hardError: outcome.verdict === "ERROR" || outcome.verdict === "UNCHECKED",
      reason: `expected COUNTEREXAMPLE (${mutation.expectedViolation}), got ${outcome.verdict} (${detail})`,
      distinctStates: outcome.distinctStates,
      trace,
      output,
    };
  }

  if (!outcome.violatedChecks.includes(mutation.expectedViolation)) {
    return {
      id: mutation.id,
      expectedViolation: mutation.expectedViolation,
      verdict: outcome.verdict,
      killed: false,
      hardError: false,
      reason: `expected violation "${mutation.expectedViolation}", got [${outcome.violatedChecks.join(", ")}]`,
      distinctStates: outcome.distinctStates,
      trace,
      output,
    };
  }

  const traceActions = trace.map((step) => step.label.split(" ")[0]);
  if (mutation.expectedTraceActions?.length) {
    const missingActions = mutation.expectedTraceActions.filter(
      (action) => !traceActions.includes(action),
    );
    if (missingActions.length > 0) {
      return {
        id: mutation.id,
        expectedViolation: mutation.expectedViolation,
        verdict: outcome.verdict,
        killed: false,
        hardError: false,
        reason: `counterexample trace missing expected action(s): ${missingActions.join(", ")}`,
        distinctStates: outcome.distinctStates,
        trace,
        output,
      };
    }
  }
  if (mutation.expectedTraceActionSequence?.length) {
    const seqMatch = matchOrderedActionSubsequence(
      traceActions,
      mutation.expectedTraceActionSequence,
    );
    if (!seqMatch.ok) {
      return {
        id: mutation.id,
        expectedViolation: mutation.expectedViolation,
        verdict: outcome.verdict,
        killed: false,
        hardError: false,
        reason: `counterexample trace did not match ordered action subsequence [${mutation.expectedTraceActionSequence.join(" -> ")}] (unmatched tail: [${seqMatch.remaining.join(" -> ")}]; actual: [${traceActions.join(" -> ")}])`,
        distinctStates: outcome.distinctStates,
        trace,
        output,
      };
    }
  }

  return {
    id: mutation.id,
    expectedViolation: mutation.expectedViolation,
    verdict: outcome.verdict,
    killed: true,
    hardError: false,
    distinctStates: outcome.distinctStates,
    trace,
    output,
  };
}

function parseCliFlags(argv) {
  const counterexample = argv.includes("--counterexample");
  const mutate = argv.includes("--mutate");
  const mutationFlagIndex = argv.indexOf("--mutation");
  let mutationId;
  if (mutationFlagIndex !== -1) {
    mutationId = argv[mutationFlagIndex + 1];
    if (!mutationId || mutationId.startsWith("-")) {
      throw new Error("--mutation requires a mutation id");
    }
  }
  return { counterexample, mutate, mutationId };
}

function loadMutations(mutationsPath, parsedConfig) {
  if (!fs.existsSync(mutationsPath)) {
    throw new Error(`Missing mutations manifest: ${mutationsPath}`);
  }
  const manifest = JSON.parse(fs.readFileSync(mutationsPath, "utf8"));
  const validationErrors = validateMutationsManifest(manifest, parsedConfig);
  if (validationErrors.length > 0) {
    throw new Error(
      `Invalid mutations manifest (${mutationsPath}):\n  ${validationErrors.join("\n  ")}`,
    );
  }
  return manifest;
}

export async function runTlcSkillCli({
  skillDir,
  moduleName,
  modelId,
  expectedActions,
  specFile = `${moduleName}.tla`,
  cfgFile = `${moduleName}.cfg`,
  mutationsFile = "mutations.json",
  allowedZeroHitActions = [],
  argv = process.argv.slice(2),
  timeoutMs = DEFAULT_TLC_TIMEOUT_MS,
}) {
  const flags = parseCliFlags(argv);
  const specSource = path.join(skillDir, specFile);
  const cfgSource = path.join(skillDir, cfgFile);
  const mutationsSource = path.join(skillDir, mutationsFile);

  const specText = fs.readFileSync(specSource, "utf8");
  const cfgText = fs.readFileSync(cfgSource, "utf8");

  let parsedConfig;
  try {
    parsedConfig = parseTlcConfig(cfgText);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`ERROR ${moduleName}: invalid .cfg (${message})`);
    console.log("Verdict: ERROR");
    return 2;
  }

  let resolvedExpectedActions = expectedActions;
  if (resolvedExpectedActions === undefined && modelId) {
    resolvedExpectedActions = loadExpectedActionsFromManifest(modelId);
  }

  const jarPath = await ensureTlcJar();
  const javaBin = resolveJavaBinary();

  const workDir = fs.mkdtempSync(
    path.join(os.tmpdir(), `linger-${moduleName.toLowerCase()}-`),
  );

  try {
    if (flags.counterexample) {
      const manifest = loadMutations(mutationsSource, parsedConfig);
      const target = manifest.mutations.find(
        (entry) => entry.defaultCounterexample === true,
      );
      if (!target) {
        throw new Error(
          `No defaultCounterexample mutation defined in ${mutationsSource}`,
        );
      }
      const res = await runSingleMutation({
        javaBin,
        jarPath,
        specText,
        parsedConfig,
        moduleName,
        mutation: target,
        parentWorkDir: workDir,
        timeoutMs,
      });
      if (!res.killed) {
        throw new Error(
          `Counterexample check "${target.id}" failed: ${res.reason}\n${res.output}`,
        );
      }
      process.stdout.write(
        `Confirmed ${target.expectedViolation} violation in temporary mutation:\n${formatTrace(res.trace)}\n`,
      );
      return 0;
    }

    if (flags.mutate || flags.mutationId) {
      const manifest = loadMutations(mutationsSource, parsedConfig);
      const selected = flags.mutationId
        ? manifest.mutations.filter((entry) => entry.id === flags.mutationId)
        : manifest.mutations;
      if (selected.length === 0) {
        throw new Error(
          `Unknown mutation id "${flags.mutationId}" in ${mutationsSource}`,
        );
      }

      const concurrency = Math.min(3, os.availableParallelism());
      console.log(
        `${moduleName} mutations (TLC v${TLC_VERSION}, ${selected.length} mutation(s))`,
      );
      const results = await mapWithConcurrency(
        selected,
        concurrency,
        (mutation) =>
          runSingleMutation({
            javaBin,
            jarPath,
            specText,
            parsedConfig,
            moduleName,
            mutation,
            parentWorkDir: workDir,
            timeoutMs,
          }),
      );

      let killedCount = 0;
      let anyHardError = false;
      let anySurvived = false;
      for (const res of results) {
        if (res.killed) {
          killedCount += 1;
          console.log(
            `KILLED  ${res.id} -> ${res.expectedViolation} (COUNTEREXAMPLE, ${res.distinctStates ?? 0} distinct states, ${res.trace.length} steps)`,
          );
        } else {
          if (res.hardError) anyHardError = true;
          else anySurvived = true;
          console.error(`FAILED  ${res.id}: ${res.reason}`);
          if (res.output.trim()) {
            console.error(res.output.trim());
          }
        }
      }
      console.log(`Killed ${killedCount}/${selected.length} mutations.`);
      return anyHardError ? 2 : anySurvived ? 1 : 0;
    }

    // Standard model-checking mode: single-pass combined BFS + coverage reachability.
    const staticGaps = configGaps(parsedConfig);
    if (staticGaps.length > 0) {
      console.error(
        `UNCHECKED ${moduleName}: config gaps (${staticGaps.join(", ")})`,
      );
      console.log("Verdict: UNCHECKED");
      return 2;
    }

    fs.copyFileSync(specSource, path.join(workDir, `${moduleName}.tla`));

    const checkList = [
      ...(parsedConfig.checkDeadlock ? ["NoDeadlock"] : []),
      ...parsedConfig.invariants,
      ...parsedConfig.properties,
    ];
    const headerParts = [`${parsedConfig.invariants.length} invariant(s)`];
    if (parsedConfig.properties.length > 0) {
      headerParts.push(`${parsedConfig.properties.length} property(ies)`);
    }
    const headerSummary = parsedConfig.checkDeadlock
      ? `${headerParts.join(", ")} + NoDeadlock`
      : headerParts.join(", ");
    console.log(`${moduleName} (TLC v${TLC_VERSION}, ${headerSummary})`);

    const combinedCfg = buildCombinedConfig(parsedConfig);
    const combinedRun = await runTlcProcess({
      javaBin,
      jarPath,
      workDir,
      moduleName,
      cfgContent: combinedCfg,
      runName: "combined",
      coverage: true,
      timeoutMs,
    });
    const combinedOutcome = classifyTlcOutcome({
      stdout: combinedRun.stdout,
      stderr: combinedRun.stderr,
      exitCode: combinedRun.exitCode,
      timedOut: combinedRun.timedOut,
      parsedConfig,
      noWarning: false,
    });

    if (combinedOutcome.verdict === "PASS") {
      if (!combinedOutcome.coverage.hasCoverage) {
        console.error(
          `UNCHECKED ${moduleName}: missing TLC -coverage 0 action statistics`,
        );
        console.log("Verdict: UNCHECKED");
        return 2;
      }
      if (combinedOutcome.coverage.unparsedHeaders.length > 0) {
        console.error(
          `UNCHECKED ${moduleName}: invalid-coverage headers (${combinedOutcome.coverage.unparsedHeaders.join("; ")})`,
        );
        console.log("Verdict: UNCHECKED");
        return 2;
      }
      if (resolvedExpectedActions !== undefined) {
        const inventory = compareCoverageActions(
          combinedOutcome.coverage,
          resolvedExpectedActions,
        );
        if (!inventory.ok) {
          const parts = [];
          if (inventory.missing.length > 0) {
            parts.push(
              `missing-expected-actions: ${inventory.missing.join(", ")}`,
            );
          }
          if (inventory.unexpected.length > 0) {
            parts.push(
              `unexpected-actions: ${inventory.unexpected.join(", ")}`,
            );
          }
          console.error(`UNCHECKED ${moduleName}: ${parts.join("; ")}`);
          console.log("Verdict: UNCHECKED");
          return 2;
        }
      }
      const deadActions = findZeroHitActions(
        combinedOutcome.coverage,
        allowedZeroHitActions,
      );
      if (deadActions.length > 0) {
        console.error(
          `UNCHECKED ${moduleName}: dead actions with 0 transition hits: ${deadActions.join(", ")}`,
        );
        console.log("Verdict: UNCHECKED");
        return 2;
      }

      for (const name of checkList) {
        console.log(`PASS  ${name}`);
      }
      console.log(
        `Explored ${combinedOutcome.distinctStates} distinct states (${combinedOutcome.generatedStates} generated, ${combinedOutcome.leftOnQueue} left on queue).`,
      );
      const uniqueActions = new Set(
        combinedOutcome.coverage.actions.map((action) => action.name),
      );
      const totalActions = uniqueActions.size;
      const deadActionCount = new Set(deadActions).size;
      console.log(
        `Coverage: ${totalActions - deadActionCount}/${totalActions} actions hit (${deadActionCount} dead actions).`,
      );
      console.log("Verdict: PASS");
      return 0;
    }

    if (combinedOutcome.verdict === "COUNTEREXAMPLE") {
      // Fallback: isolate each check so every violated check prints its own FAIL + compact diff trace.
      const concurrency = Math.min(3, os.availableParallelism());
      const isolatedRuns = await mapWithConcurrency(
        checkList,
        concurrency,
        async (checkName) => {
          const isoCfg = buildTargetedCheckConfig(parsedConfig, checkName);
          const isoParsed = parseTlcConfig(isoCfg);
          const run = await runTlcProcess({
            javaBin,
            jarPath,
            workDir,
            moduleName,
            cfgContent: isoCfg,
            runName: `iso-${checkName}`,
            coverage: false,
            timeoutMs,
          });
          const outcome = classifyTlcOutcome({
            stdout: run.stdout,
            stderr: run.stderr,
            exitCode: run.exitCode,
            timedOut: run.timedOut,
            parsedConfig: isoParsed,
            noWarning: false,
          });
          return {
            checkName,
            outcome,
            output: `${run.stdout}${run.stderr}`,
          };
        },
      );

      let anyFailed = false;
      let anyHardError = false;
      let stateCounts;
      for (const item of isolatedRuns) {
        if (item.outcome.verdict === "PASS") {
          stateCounts ??= {
            distinct: item.outcome.distinctStates,
            generated: item.outcome.generatedStates,
            left: item.outcome.leftOnQueue,
          };
          console.log(`PASS  ${item.checkName}`);
        } else if (item.outcome.verdict === "COUNTEREXAMPLE") {
          anyFailed = true;
          console.log(`FAIL  ${item.checkName}`);
          const trace = extractTrace(item.output);
          if (trace.length > 0) {
            console.log(formatTrace(trace));
          } else {
            console.log(item.output.trim());
          }
        } else if (item.outcome.verdict === "UNCHECKED") {
          anyHardError = true;
          console.error(
            `UNCHECKED ${item.checkName} (${item.outcome.uncheckedReasons.join(", ")})`,
          );
          console.error(item.output.trim());
        } else {
          anyHardError = true;
          console.error(
            `ERROR ${item.checkName} (TLC exit ${item.outcome.exitCode})`,
          );
          console.error(item.output.trim());
        }
      }
      if (stateCounts) {
        console.log(
          `Explored ${stateCounts.distinct} distinct states (${stateCounts.generated} generated, ${stateCounts.left} left on queue).`,
        );
      }
      console.log(`Verdict: ${anyHardError ? "ERROR" : "COUNTEREXAMPLE"}`);
      return anyHardError ? 2 : anyFailed ? 1 : 2;
    }

    if (combinedOutcome.verdict === "UNCHECKED") {
      console.error(
        `UNCHECKED ${moduleName} (${combinedOutcome.uncheckedReasons.join(", ")})`,
      );
      const output = `${combinedRun.stdout}${combinedRun.stderr}`.trim();
      if (output) console.error(output);
      console.log("Verdict: UNCHECKED");
      return 2;
    }

    console.error(`ERROR ${moduleName} (TLC exit ${combinedOutcome.exitCode})`);
    const output = `${combinedRun.stdout}${combinedRun.stderr}`.trim();
    if (output) console.error(output);
    console.log("Verdict: ERROR");
    return 2;
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}
