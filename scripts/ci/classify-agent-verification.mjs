// Path-aware fast-track classifier for `.github/workflows/agent-verification.yml`.
// Uses only Node.js built-ins so it can run immediately after checkout, before
// `pnpm install` or browser setup. Any non-PR event, git failure, empty diff,
// or unrecognized path fails closed to `full`.
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";

const repositoryRoot = fileURLToPath(new URL("../..", import.meta.url));

export const MODES = Object.freeze(["skip", "quick", "full"]);

const MODE_RANK = Object.freeze({
  skip: 0,
  quick: 1,
  full: 2,
});

export const EVOLUTION_ATLAS_SKIP_PATHS = new Set([
  "apps/web/src/features/evolution-atlas/evolution-manifest.ts",
  "apps/web/src/features/evolution-atlas/evolution-atlas.messages.ts",
  "apps/web/src/features/evolution-atlas/evolution-atlas-storage.ts",
  "apps/web/src/features/evolution-atlas/evolution-atlas-manifest.test.ts",
]);

// Paths that always require full E2E verification, checked before any skip or
// quick rule so verification contracts, harnesses, E2E specs, formal models,
// and dependency manifests can never be bypassed.
export const FULL_PROTECTED_EXACT_PATHS = new Set([
  ".github/workflows/agent-verification.yml",
  "scripts/ci/classify-agent-verification.mjs",
  "scripts/ci/check-changed-files.sh",
  "evolution/guards/run-tear-suite.mjs",
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  ".npmrc",
  ".node-version",
  "e2e.config.ts",
  "e2e.real.config.ts",
  "vitest.config.ts",
  "apps/web/vitest.isolation.ts",
  "apps/web/vite.config.ts",
  "apps/web/src/test/setup.ts",
  "apps/web/static-host.mjs",
  "apps/web/build-assets.mjs",
  "apps/node-services/vitest.config.ts",
  "apps/node-services/tests/wait-for-interval.ts",
  "apps/web/src/features/library/use-library-bulk-actions.test.tsx",
  "apps/web/src/app/route-error-surfaces.test.tsx",
  "apps/node-services/tests/document/document-changes.api.test.ts",
  "apps/node-services/tests/document/document-runtime-invariants.property.test.ts",
  "apps/computer/local-daemon/internal/privacy/regression_property_test.go",
  "apps/computer/local-daemon/internal/daemon/operation_start_accepted_test.go",
  "apps/computer/local-daemon/internal/daemon/core_regression_property_test.go",
  "apps/teamhub/tests/integration/automation_codex_audit_fixes_test.go",
  "apps/teamhub/tests/integration/automation_event_listener_audit_test.go",
  "apps/teamhub/tests/integration/unified_document_semantic_mutation_service_test.go",
  "apps/teamhub/tests/integration/task_delegation_lifecycle_test.go",
  "apps/teamhub/tests/integration/room_document_append_storage_test.go",
  "apps/teamhub/tests/integration/offline_replay_test.go",
  "apps/teamhub/tests/integration/testdata/agent_skill_directory.sql",
  "apps/teamhub/scripts/with-test-database.sh",
]);

export const FULL_PROTECTED_PREFIXES = [
  "scripts/verification/",
  ".github/actions/setup/",
  "e2e/",
  "apps/web/e2e/",
  "tests/",
  "patches/",
  ".agents/skills/document-durability/",
  ".agents/skills/runner-operation-lifecycle/",
];

const FORMAL_MODEL_SUFFIXES = [".tear.ts", ".tear.tsx", ".system.ts"];

const UNIT_TEST_SUFFIXES = [".test.ts", ".test.tsx", "_test.go", ".spec.ts"];

function normalizePath(rawPath) {
  const value = String(rawPath ?? "").trim();
  if (!value) return null;
  // Quoted git diff output cannot be safely parsed without -z; fail closed.
  if (value.startsWith('"')) return null;
  const posix = value.replaceAll("\\", "/").replace(/^\.\//, "");
  if (!posix || posix.startsWith("/")) return null;
  const segments = posix.split("/");
  if (segments.some((segment) => segment === "" || segment === "..")) {
    return null;
  }
  return posix;
}

export function classifyFile(rawPath) {
  const file = normalizePath(rawPath);
  if (!file) {
    return {
      file: String(rawPath ?? ""),
      mode: "full",
      category: "invalid-path-fail-closed",
    };
  }

  if (
    FULL_PROTECTED_EXACT_PATHS.has(file) ||
    FULL_PROTECTED_PREFIXES.some((prefix) => file.startsWith(prefix)) ||
    FORMAL_MODEL_SUFFIXES.some((suffix) => file.endsWith(suffix))
  ) {
    return { file, mode: "full", category: "verification-or-manifest" };
  }

  if (file.startsWith("docs/")) {
    return { file, mode: "skip", category: "docs" };
  }
  if (file.endsWith(".md")) {
    return { file, mode: "skip", category: "markdown" };
  }
  if (file === "NOTICE" || /^LICENSE[^/]*$/i.test(file)) {
    return { file, mode: "skip", category: "legal-doc" };
  }
  if (file.startsWith("apps/homepage/")) {
    return { file, mode: "skip", category: "homepage" };
  }
  if (file.startsWith("mobile/")) {
    return { file, mode: "skip", category: "mobile" };
  }
  if (file.startsWith("evolution/")) {
    return { file, mode: "skip", category: "evolution" };
  }
  if (file.startsWith("apps/web/src/i18n/locales/") && file.endsWith(".json")) {
    return { file, mode: "skip", category: "web-i18n-locales" };
  }
  if (EVOLUTION_ATLAS_SKIP_PATHS.has(file)) {
    return { file, mode: "skip", category: "evolution-atlas-metadata" };
  }
  if (UNIT_TEST_SUFFIXES.some((suffix) => file.endsWith(suffix))) {
    return { file, mode: "skip", category: "unit-test-only" };
  }

  if (file.startsWith("scripts/")) {
    return { file, mode: "quick", category: "scripts" };
  }
  if (file.startsWith("packages/")) {
    return { file, mode: "quick", category: "packages" };
  }
  if (file.startsWith("contracts/")) {
    return { file, mode: "quick", category: "contracts" };
  }
  if (file.startsWith(".github/workflows/")) {
    return { file, mode: "quick", category: "workflows" };
  }

  return { file, mode: "full", category: "runtime-or-unclassified" };
}

function summarizeList(items, limit = 5) {
  if (items.length <= limit) return items.join(", ");
  return `${items.slice(0, limit).join(", ")}, and ${items.length - limit} more`;
}

export function classifyVerificationRun({
  eventName = "",
  files = null,
  diffError = null,
} = {}) {
  const normalizedEvent = String(eventName ?? "").trim();
  if (normalizedEvent !== "pull_request") {
    return {
      mode: "full",
      eventName: normalizedEvent || "unknown",
      filesCount: Array.isArray(files) ? files.length : 0,
      categories: [],
      triggers: [],
      reason: `Event '${normalizedEvent || "unknown"}' always runs full verification.`,
    };
  }

  if (diffError) {
    const detail = String(
      diffError instanceof Error ? diffError.message : diffError,
    )
      .replace(/\s+/g, " ")
      .trim();
    return {
      mode: "full",
      eventName: normalizedEvent,
      filesCount: 0,
      categories: ["diff-error-fail-closed"],
      triggers: [],
      reason: `Fail-closed to full verification: unable to list changed files (${detail || "unknown error"}).`,
    };
  }

  if (!Array.isArray(files) || files.length === 0) {
    return {
      mode: "full",
      eventName: normalizedEvent,
      filesCount: 0,
      categories: ["empty-diff-fail-closed"],
      triggers: [],
      reason:
        "Fail-closed to full verification: changed file list is empty or unavailable.",
    };
  }

  const classified = files.map((file) => classifyFile(file));
  let maxMode = "skip";
  for (const entry of classified) {
    if (MODE_RANK[entry.mode] > MODE_RANK[maxMode]) {
      maxMode = entry.mode;
    }
  }

  const categories = [
    ...new Set(
      classified
        .filter((entry) => entry.mode === maxMode)
        .map((entry) => entry.category),
    ),
  ].sort();
  const triggers = classified
    .filter((entry) => entry.mode === maxMode)
    .map((entry) => entry.file);

  let reason;
  if (maxMode === "skip") {
    reason = `Skipped heavy Playwright E2E: all ${files.length} changed file(s) are outside Web/Desktop runtime scope (${categories.join(", ")}).`;
  } else if (maxMode === "quick") {
    reason = `Selected quick verification (pnpm verify:quick): ${triggers.length} of ${files.length} changed file(s) touch ${categories.join(", ")} (${summarizeList(triggers)}) with no app runtime edits.`;
  } else {
    reason = `Selected full verification (pnpm verify:full): ${triggers.length} of ${files.length} changed file(s) require full coverage (${summarizeList(triggers)}).`;
  }

  return {
    mode: maxMode,
    eventName: normalizedEvent,
    filesCount: files.length,
    categories,
    triggers,
    reason,
  };
}

const SYNTHETIC_PR_MERGE_REF_PATTERN = /^refs\/pull\/\d+\/merge$/;

function tryGit(git, args, cwd) {
  try {
    return String(git(args, cwd) ?? "").trim();
  } catch {
    return null;
  }
}

// Resolves the effective diff base for git diff on a pull_request run.
// When GitHub regenerates refs/pull/<n>/merge against a newer base tip while
// pull_request.base.sha remains frozen at an older commit, advances a stale
// base to HEAD^1 ONLY when head is provably a synthetic 2-parent PR merge
// commit (parent1 = live base, parent2 = PR head). Contributor merge commits
// (`git merge main` where parent1 is the PR branch) fail closed to raw base.
export function resolveEffectiveBaseForGit({
  base,
  head = "HEAD",
  cwd = repositoryRoot,
  git = defaultGit,
  env = process.env,
  prHeadSha,
}) {
  const rawBase = String(base ?? "").trim();
  const rawHead = String(head ?? "HEAD").trim();
  if (!rawBase) {
    throw new Error("missing BASE ref for pull_request diff");
  }

  const baseCommit = tryGit(
    git,
    ["rev-parse", "--verify", "--quiet", `${rawBase}^{commit}`],
    cwd,
  );
  const headCommit = tryGit(
    git,
    ["rev-parse", "--verify", "--quiet", `${rawHead}^{commit}`],
    cwd,
  );
  if (!baseCommit || !headCommit) {
    return {
      base: rawBase,
      effectiveBase: rawBase,
      head: rawHead,
      adjusted: false,
    };
  }

  // Must be an exact 2-parent merge commit (never single-parent or octopus).
  const parent1 = tryGit(
    git,
    ["rev-parse", "--verify", "--quiet", `${headCommit}^1^{commit}`],
    cwd,
  );
  const parent2 = tryGit(
    git,
    ["rev-parse", "--verify", "--quiet", `${headCommit}^2^{commit}`],
    cwd,
  );
  const parent3 = tryGit(
    git,
    ["rev-parse", "--verify", "--quiet", `${headCommit}^3^{commit}`],
    cwd,
  );
  if (!parent1 || !parent2 || parent3) {
    return {
      base: rawBase,
      effectiveBase: rawBase,
      head: headCommit,
      adjusted: false,
    };
  }

  // Check whether the current merge-base is strictly behind parent1.
  const currentMergeBase = tryGit(
    git,
    ["merge-base", baseCommit, headCommit],
    cwd,
  );
  if (
    !currentMergeBase ||
    currentMergeBase === parent1 ||
    tryGit(
      git,
      ["merge-base", "--is-ancestor", currentMergeBase, parent1],
      cwd,
    ) === null
  ) {
    return {
      base: rawBase,
      effectiveBase: rawBase,
      head: headCommit,
      adjusted: false,
    };
  }

  // Never rewrite base on non-pull_request CI events (e.g. push or merge_group).
  const githubEventName = String(env?.GITHUB_EVENT_NAME ?? "").trim();
  if (githubEventName && githubEventName !== "pull_request") {
    return {
      base: rawBase,
      effectiveBase: rawBase,
      head: headCommit,
      adjusted: false,
    };
  }

  let provenSyntheticMerge = false;
  const effectivePrHead = String(prHeadSha ?? env?.PR_HEAD_SHA ?? "").trim();

  // Proof 1: caller provided PR_HEAD_SHA and it matches parent2 (and differs
  // from parent1). By DAG acyclicity, a contributor's merge commit at
  // PR_HEAD_SHA can never have PR_HEAD_SHA as its own second parent.
  if (effectivePrHead) {
    const prHeadCommit = tryGit(
      git,
      ["rev-parse", "--verify", "--quiet", `${effectivePrHead}^{commit}`],
      cwd,
    );
    if (prHeadCommit && parent2 === prHeadCommit && parent1 !== prHeadCommit) {
      provenSyntheticMerge = true;
    }
  } else {
    // Proof 2: GitHub Actions synthetic PR merge ref (`refs/pull/<n>/merge`),
    // bound to the checked-out merge ref or GITHUB_SHA.
    const githubRef = String(env?.GITHUB_REF ?? "").trim();
    if (SYNTHETIC_PR_MERGE_REF_PATTERN.test(githubRef)) {
      let refOk = true;
      const remoteMergeRef = `refs/remotes/${githubRef.slice("refs/".length)}`;
      const localMergeSha =
        tryGit(
          git,
          ["rev-parse", "--verify", "--quiet", `${remoteMergeRef}^{commit}`],
          cwd,
        ) ||
        tryGit(
          git,
          ["rev-parse", "--verify", "--quiet", `${githubRef}^{commit}`],
          cwd,
        );
      const githubSha = String(env?.GITHUB_SHA ?? "").trim();
      if (localMergeSha) {
        if (headCommit !== localMergeSha) {
          refOk = false;
        }
      } else if (githubSha) {
        const ghShaCommit = tryGit(
          git,
          ["rev-parse", "--verify", "--quiet", `${githubSha}^{commit}`],
          cwd,
        );
        if (!ghShaCommit || headCommit !== ghShaCommit) {
          refOk = false;
        }
      }
      if (refOk) {
        provenSyntheticMerge = true;
      }
    }
  }

  if (provenSyntheticMerge) {
    return {
      base: rawBase,
      effectiveBase: parent1,
      head: headCommit,
      adjusted: true,
    };
  }

  return {
    base: rawBase,
    effectiveBase: rawBase,
    head: headCommit,
    adjusted: false,
  };
}

export function listChangedFilesFromGit({
  base,
  head = "HEAD",
  cwd = repositoryRoot,
  git = defaultGit,
  env = process.env,
  prHeadSha,
}) {
  if (!base || !String(base).trim()) {
    throw new Error("missing BASE ref for pull_request diff");
  }
  const resolved = resolveEffectiveBaseForGit({
    base,
    head,
    cwd,
    git,
    env,
    prHeadSha,
  });
  if (resolved.adjusted) {
    process.stderr.write(
      `classify-agent-verification: BASE=${resolved.base} EFFECTIVE_BASE=${resolved.effectiveBase} HEAD=${resolved.head}\n`,
    );
  }
  const output = git(
    [
      "-c",
      "core.quotePath=false",
      "diff",
      "-z",
      "--name-only",
      "--no-renames",
      `${resolved.effectiveBase}...${String(head).trim()}`,
    ],
    cwd,
  );
  return output.split("\0").filter((entry) => entry !== "");
}

function defaultGit(args, cwd) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 64 * 1024 * 1024,
  });
}

export function parseFileListInput(text, { nullDelimited = false } = {}) {
  if (nullDelimited) {
    return String(text ?? "")
      .split("\0")
      .filter((entry) => entry !== "");
  }
  return String(text ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((entry) => entry !== "");
}

export function formatStepSummary(result) {
  const lines = [
    "### Agent Verification Fast-Track Routing",
    "",
    `- **Selected mode**: \`${result.mode}\``,
    `- **Event**: \`${result.eventName}\``,
    `- **Changed files**: ${result.filesCount}`,
    `- **Reason**: ${result.reason}`,
  ];
  if (result.categories.length > 0) {
    lines.push(
      `- **Categories**: ${result.categories.map((item) => `\`${item}\``).join(", ")}`,
    );
  }
  if (result.triggers.length > 0 && result.mode !== "skip") {
    lines.push(
      `- **Triggering paths (sample)**: ${result.triggers
        .slice(0, 10)
        .map((item) => `\`${item}\``)
        .join(
          ", ",
        )}${result.triggers.length > 10 ? `, and ${result.triggers.length - 10} more` : ""}`,
    );
  }
  lines.push("");
  return lines.join("\n");
}

function sanitizeOutputLine(value) {
  return String(value ?? "")
    .replace(/[\r\n]+/g, " ")
    .trim();
}

export function formatGithubOutputs(result) {
  return [
    `mode=${MODES.includes(result.mode) ? result.mode : "full"}`,
    `reason=${sanitizeOutputLine(result.reason)}`,
    `files_count=${Number.isFinite(result.filesCount) ? result.filesCount : 0}`,
  ].join("\n");
}

export function parseCliArgs(argv) {
  const options = {
    eventName: process.env.GITHUB_EVENT_NAME ?? "",
    base: process.env.BASE ?? "",
    head: "HEAD",
    prHeadSha: process.env.PR_HEAD_SHA ?? "",
    format: "json",
    nullDelimited: false,
    filesFrom: undefined,
    githubOutput: undefined,
    stepSummary: undefined,
    repoRoot: repositoryRoot,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const nextValue = () => {
      index += 1;
      if (index >= argv.length) {
        throw new Error(`${arg} requires a value`);
      }
      return argv[index];
    };
    switch (arg) {
      case "--event":
        options.eventName = nextValue();
        break;
      case "--base":
        options.base = nextValue();
        break;
      case "--head":
        options.head = nextValue();
        break;
      case "--pr-head":
        options.prHeadSha = nextValue();
        break;
      case "--files-from":
        options.filesFrom = nextValue();
        break;
      case "-z":
      case "--null":
        options.nullDelimited = true;
        break;
      case "--format":
        options.format = nextValue();
        break;
      case "--github-output":
        options.githubOutput = nextValue();
        break;
      case "--step-summary":
        options.stepSummary = nextValue();
        break;
      case "--repo-root":
        options.repoRoot = path.resolve(nextValue());
        break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return options;
}

function main() {
  let options;
  try {
    options = parseCliArgs(process.argv.slice(2));
  } catch (error) {
    const fallback = classifyVerificationRun({
      eventName: "pull_request",
      diffError: error,
    });
    process.stderr.write(`classify-agent-verification: ${fallback.reason}\n`);
    process.stdout.write(`${JSON.stringify(fallback, null, 2)}\n`);
    process.exit(2);
  }

  let result;
  if (String(options.eventName).trim() !== "pull_request") {
    result = classifyVerificationRun({ eventName: options.eventName });
  } else {
    try {
      const files =
        options.filesFrom !== undefined
          ? parseFileListInput(
              options.filesFrom === "-"
                ? readFileSync(0, "utf8")
                : readFileSync(path.resolve(options.filesFrom), "utf8"),
              { nullDelimited: options.nullDelimited },
            )
          : listChangedFilesFromGit({
              base: options.base,
              head: options.head,
              prHeadSha: options.prHeadSha,
              cwd: options.repoRoot,
            });
      result = classifyVerificationRun({
        eventName: options.eventName,
        files,
      });
    } catch (error) {
      result = classifyVerificationRun({
        eventName: options.eventName,
        diffError: error,
      });
    }
  }

  if (options.githubOutput) {
    appendFileSync(
      options.githubOutput,
      `${formatGithubOutputs(result)}\n`,
      "utf8",
    );
  }
  if (options.stepSummary) {
    appendFileSync(
      options.stepSummary,
      `${formatStepSummary(result)}\n`,
      "utf8",
    );
  }

  switch (options.format) {
    case "github":
      process.stdout.write(`${formatGithubOutputs(result)}\n`);
      break;
    case "summary":
      process.stdout.write(`${formatStepSummary(result)}\n`);
      break;
    case "json":
    default:
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      break;
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  main();
}
