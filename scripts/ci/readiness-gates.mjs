// Repository quality gates scored by the agent-readiness audit.
// Thresholds are a ratchet of the tree measured on 2026-12-12: a file may
// not grow past the recorded line count or decision-point count, and a
// normalized source line may not gain a new duplicate outside the baseline.
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const SOURCE_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".mjs",
  ".cjs",
  ".go",
  ".kt",
  ".kts",
]);

const SKIP_DIRECTORIES = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  "coverage",
  "test-results",
  "playwright-report",
  ".worktrees",
  ".cache",
  ".contracts-build",
  ".e2e",
  ".linger-runtime",
  ".local",
  ".pnpm-store",
  ".simplexai-runtime",
  ".teamhub",
  ".bin",
  ".artifacts",
  "vendor",
  "generated",
]);

const DECISION_POINT = /\b(?:if|for|while|case|catch)\b|&&|\|\||\?\?/g;

const MARKER = /\b(?:TODO|FIXME)\b/g;
const LINKED_MARKER = /\b(?:TODO|FIXME)\(#\d+\)/;
const COMMENT_PREFIX = /^\s*(?:\/\/|\/\*|\*|<!--|#)/;

export const MINIMUM_RELEASE_AGE_MINUTES = 7 * 24 * 60;
export const GO_TOOLCHAIN_BASELINE = {
  "apps/teamhub/go.mod": "go1.26.5",
  "apps/relay/go.mod": "go1.26.5",
  "apps/computer/local-daemon/go.mod": "go1.26.0",
  "mobile/go.mod": "go1.27.3",
};

const repositoryRoot = fileURLToPath(new URL("../..", import.meta.url));

export function repositoryRootPath() {
  return repositoryRoot;
}

function isGenerated(relativePath) {
  return (
    relativePath.includes("/generated/") ||
    relativePath.endsWith(".gen.go") ||
    relativePath.endsWith(".sql.go") ||
    relativePath.endsWith(".gen.ts")
  );
}

export function collectSourceFiles(root = repositoryRoot) {
  const files = [];
  const walk = (directory) => {
    let entries;
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (SKIP_DIRECTORIES.has(entry.name)) continue;
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        walk(absolute);
        continue;
      }
      if (!SOURCE_EXTENSIONS.has(path.extname(entry.name))) continue;
      const relative = path.relative(root, absolute).split(path.sep).join("/");
      if (isGenerated(relative)) continue;
      files.push({ absolute, relative });
    }
  };
  walk(root);
  files.sort((left, right) => left.relative.localeCompare(right.relative));
  return files;
}

function stripNoise(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(^|[^:])\/\/[^\n]*/g, "$1")
    .replace(/`(?:\\[\s\S]|[^\\`])*`/g, '""')
    .replace(/"(?:\\.|[^\\"])*"/g, '""')
    .replace(/'(?:\\.|[^\\'])*'/g, '""');
}

export function measureFile(absolute) {
  const source = readFileSync(absolute, "utf8");
  const lines = source.split(/\n/);
  const stripped = stripNoise(source);
  const decisionPoints = stripped.match(DECISION_POINT)?.length ?? 0;
  const markers = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    if (!MARKER.test(line)) {
      MARKER.lastIndex = 0;
      continue;
    }
    MARKER.lastIndex = 0;
    if (!COMMENT_PREFIX.test(line)) continue;
    if (LINKED_MARKER.test(line)) continue;
    markers.push({ line: index + 1, text: line.trim().slice(0, 160) });
  }
  return { lines: lines.length, decisionPoints, markers };
}

function readJson(relativePath, root) {
  return JSON.parse(readFileSync(path.join(root, relativePath), "utf8"));
}

export function checkSizeAndComplexity(root = repositoryRoot) {
  const baseline = readJson("scripts/ci/readiness-baseline.json", root);
  const allowedLines = new Map(Object.entries(baseline.lines));
  const allowedComplexity = new Map(Object.entries(baseline.complexity));
  const failures = [];
  for (const file of collectSourceFiles(root)) {
    const measured = measureFile(file.absolute);
    const lineLimit = allowedLines.get(file.relative) ?? baseline.maxLines;
    const complexityLimit =
      allowedComplexity.get(file.relative) ?? baseline.maxDecisionPoints;
    if (measured.lines > lineLimit) {
      failures.push(
        `${file.relative} has ${measured.lines} lines, above ${lineLimit}`,
      );
    }
    if (measured.decisionPoints > complexityLimit) {
      failures.push(
        `${file.relative} has ${measured.decisionPoints} decision points, above ${complexityLimit}`,
      );
    }
    for (const marker of measured.markers) {
      failures.push(
        `${file.relative}:${marker.line} tech-debt marker must be TODO(#123) or FIXME(#123): ${marker.text}`,
      );
    }
  }
  return failures;
}

function normalizedLine(line) {
  const trimmed = line.replace(/\s+/g, " ").trim();
  if (trimmed.length < 80) return "";
  if (COMMENT_PREFIX.test(trimmed)) return "";
  return trimmed;
}

export function duplicateFingerprints(root = repositoryRoot) {
  const owners = new Map();
  for (const file of collectSourceFiles(root)) {
    if (
      file.relative.endsWith(".test.ts") ||
      file.relative.endsWith(".test.tsx") ||
      file.relative.endsWith("_test.go") ||
      file.relative.endsWith("Test.kt")
    ) {
      continue;
    }
    const lines = readFileSync(file.absolute, "utf8").split(/\n/);
    const seen = new Set();
    for (const line of lines) {
      const normalized = normalizedLine(line);
      if (!normalized || seen.has(normalized)) continue;
      seen.add(normalized);
      const current = owners.get(normalized) ?? [];
      current.push(file.relative);
      owners.set(normalized, current);
    }
  }
  return owners;
}

export function checkDuplicates(root = repositoryRoot) {
  const baseline = readJson("scripts/ci/readiness-duplicates.json", root);
  const allowed = new Map(Object.entries(baseline.groups));
  const failures = [];
  for (const [line, files] of duplicateFingerprints(root)) {
    const unique = [...new Set(files)].sort();
    if (unique.length < 2) continue;
    const known = allowed.get(line);
    if (!known) {
      failures.push(
        `new duplicate line in ${unique.slice(0, 4).join(", ")}: ${line.slice(0, 120)}`,
      );
      continue;
    }
    const extra = unique.filter((file) => !known.includes(file));
    if (extra.length > 0) {
      failures.push(
        `duplicate line spread to ${extra.join(", ")}: ${line.slice(0, 120)}`,
      );
    }
  }
  return failures;
}

export function checkDependencyPolicy(root = repositoryRoot) {
  const failures = [];
  const workspace = readFileSync(
    path.join(root, "pnpm-workspace.yaml"),
    "utf8",
  );
  const age = workspace.match(/^minimumReleaseAge:\s*(\d+)\s*$/m);
  if (!age || Number(age[1]) < MINIMUM_RELEASE_AGE_MINUTES) {
    failures.push(
      `pnpm-workspace.yaml minimumReleaseAge must be at least ${MINIMUM_RELEASE_AGE_MINUTES} minutes`,
    );
  }
  const renovate = readFileSync(path.join(root, "renovate.json"), "utf8");
  if (!/"minimumReleaseAge"\s*:\s*"7 days"/.test(renovate)) {
    failures.push('renovate.json must set "minimumReleaseAge": "7 days"');
  }
  if (!/"groupName"\s*:/.test(renovate)) {
    failures.push("renovate.json must group dependency updates");
  }
  for (const [relativePath, expected] of Object.entries(
    GO_TOOLCHAIN_BASELINE,
  )) {
    const source = readFileSync(path.join(root, relativePath), "utf8");
    const toolchain = source.match(/^toolchain\s+(\S+)/m);
    const declared = toolchain?.[1] ?? source.match(/^go\s+(\S+)/m)?.[1];
    const normalized = declared?.startsWith("go") ? declared : `go${declared}`;
    if (normalized !== expected) {
      failures.push(
        `${relativePath} toolchain ${normalized ?? "missing"} drifted from baseline ${expected}`,
      );
    }
  }
  return failures;
}

export function checkObservabilityInventory(root = repositoryRoot) {
  const inventory = readJson("scripts/ci/app-observability.json", root);
  const failures = [];
  for (const [app, record] of Object.entries(inventory.apps)) {
    for (const relativePath of record.evidence) {
      const absolute = path.join(root, relativePath);
      try {
        if (!statSync(absolute).isFile()) {
          failures.push(`${app} evidence is not a file: ${relativePath}`);
        }
      } catch {
        failures.push(`${app} evidence is missing: ${relativePath}`);
      }
    }
  }
  return failures;
}

function report(failures) {
  if (failures.length === 0) return 0;
  for (const failure of failures) console.error(failure);
  return 1;
}

function main(argv) {
  const command = argv[2] ?? "all";
  const checks = {
    size: checkSizeAndComplexity,
    duplicates: checkDuplicates,
    dependencies: checkDependencyPolicy,
    observability: checkObservabilityInventory,
  };
  const selected =
    command === "all" ? Object.entries(checks) : [[command, checks[command]]];
  if (!selected[0]?.[1]) {
    console.error(
      `Usage: node scripts/ci/readiness-gates.mjs [${Object.keys(checks).join("|")}|all]`,
    );
    return 2;
  }
  let status = 0;
  for (const [name, check] of selected) {
    const failures = check();
    if (failures.length > 0) {
      console.error(`readiness ${name}: ${failures.length} failure(s)`);
      status = report(failures.slice(0, 40)) || status;
    }
  }
  if (status === 0) console.log(`readiness ${command}: ok`);
  return status;
}

if (
  process.argv[1] &&
  fileURLToPath(import.meta.url) === path.resolve(process.argv[1])
) {
  process.exitCode = main(process.argv);
}
