// Runs the small new request-log tests under coverage and fails below 50%.
// Node's built-in LCOV reporter covers the self-contained TypeScript loggers.
// Go's cover profile covers the three request-log packages.
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../..", import.meta.url));
const MINIMUM_PERCENT = 50;

const nodeFiles = [
  "apps/computer/computer-log.ts",
  "apps/chrome-extension/src/extension-log.ts",
];

export const GO_SUITES = {
  "go-teamhub": "apps/teamhub",
  "go-relay": "apps/relay",
  "go-mobile": "mobile",
};

export const VALID_SUITES = new Set(["all", "js", ...Object.keys(GO_SUITES)]);

export function parseArgs(argv) {
  let suite = "all";
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--suite") {
      index += 1;
      const value = argv[index];
      if (!value || !VALID_SUITES.has(value)) {
        throw new Error(
          `--suite must be one of ${[...VALID_SUITES].join(", ")} (got ${value ?? "missing"})`,
        );
      }
      suite = value;
      continue;
    }
    throw new Error(`Unknown argument: ${arg}`);
  }
  return { suite };
}

function run(command, args, cwd, env = process.env) {
  const result = spawnSync(command, args, {
    cwd,
    env,
    encoding: "utf8",
  });
  return {
    status: result.status ?? 1,
    output: `${result.stdout ?? ""}\n${result.stderr ?? ""}`,
  };
}

function parseLcovLineCoverage(lcovOutput) {
  const coverage = new Map();
  for (const record of lcovOutput.split("end_of_record")) {
    const sfMatch = record.match(/^SF:(.+)$/m);
    const lfMatch = record.match(/^LF:(\d+)$/m);
    const lhMatch = record.match(/^LH:(\d+)$/m);
    if (!sfMatch || !lfMatch || !lhMatch) continue;
    const normalized = sfMatch[1].trim().replaceAll("\\", "/");
    const found = Number(lfMatch[1]);
    const hit = Number(lhMatch[1]);
    const pct = found > 0 ? (hit / found) * 100 : 0;
    coverage.set(normalized, pct);
  }
  return coverage;
}

function lookupLcovPercent(coverageMap, relativeFile) {
  for (const [sf, pct] of coverageMap) {
    if (sf === relativeFile || sf.endsWith(`/${relativeFile}`)) {
      return pct;
    }
  }
  return undefined;
}

function percent(output, pattern) {
  const match = output.match(pattern);
  return match ? Number(match[1]) : undefined;
}

function main(argv = process.argv.slice(2)) {
  let suite;
  try {
    ({ suite } = parseArgs(argv));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 2;
  }

  const failures = [];
  if (suite === "all" || suite === "js") {
    const nodeRun = run(
      "node",
      [
        "--experimental-strip-types",
        "--experimental-test-coverage",
        "--test-reporter=lcov",
        "--test",
        "scripts/ci/coverage-smoke.test.mjs",
      ],
      root,
    );
    if (nodeRun.status !== 0) {
      failures.push(`node coverage smoke failed\n${nodeRun.output}`);
    }
    const lcovCoverage = parseLcovLineCoverage(nodeRun.output);
    for (const file of nodeFiles) {
      const value = lookupLcovPercent(lcovCoverage, file);
      if (value === undefined || value < MINIMUM_PERCENT) {
        failures.push(
          `${file} line coverage ${value ?? "missing"}% is below ${MINIMUM_PERCENT}%`,
        );
      }
    }
  }

  const selectedGoModules =
    suite === "all"
      ? Object.values(GO_SUITES)
      : suite in GO_SUITES
        ? [GO_SUITES[suite]]
        : [];
  if (selectedGoModules.length > 0) {
    // When running all Go modules together (Go 1.26 in teamhub/relay and Go 1.27
    // in mobile), override any pinned GOTOOLCHAIN exported by Makefile. Single-
    // module suites reuse the caller's warm Go toolchain (e.g. GOTOOLCHAIN=local
    // in CI) and align on CGO_ENABLED=0 -trimpath to hit restored GOCACHE entries.
    const goEnv = {
      ...process.env,
      GOTOOLCHAIN: suite === "all" ? "auto" : process.env.GOTOOLCHAIN || "auto",
      CGO_ENABLED: "0",
    };
    for (const moduleDir of selectedGoModules) {
      const goRun = run(
        "go",
        ["test", "-trimpath", "-cover", "./internal/platform/requestlog"],
        path.join(root, moduleDir),
        goEnv,
      );
      const value = percent(goRun.output, /coverage:\s+([0-9.]+)%/);
      if (
        goRun.status !== 0 ||
        value === undefined ||
        value < MINIMUM_PERCENT
      ) {
        failures.push(
          `${moduleDir} statement coverage ${value ?? "missing"}% is below ${MINIMUM_PERCENT}%\n${goRun.output.trim()}`,
        );
      }
    }
  }

  if (failures.length > 0) {
    for (const failure of failures) console.error(failure);
    return 1;
  }
  console.log(`coverage threshold (${suite}): ok (>= ${MINIMUM_PERCENT}%)`);
  return 0;
}

if (
  process.argv[1] &&
  fileURLToPath(import.meta.url) === path.resolve(process.argv[1])
) {
  process.exitCode = main();
}
