import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";
import { parse } from "yaml";

import { formatPlan, planChecks, readWorkspace } from "../check-plan.mjs";
import {
  classifyFile,
  classifyVerificationRun,
  formatGithubOutputs,
  formatStepSummary,
  listChangedFilesFromGit,
  parseFileListInput,
  resolveEffectiveBaseForGit,
} from "./classify-agent-verification.mjs";

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const classifierCli = path.join(
  repoRoot,
  "scripts/ci/classify-agent-verification.mjs",
);
const runWithEnvCli = path.join(repoRoot, "scripts/run-with-env.mjs");

const SAME_REPO_GUARD =
  "github.event.pull_request.head.repo.full_name == github.repository";

const LINUX_RUNNER_VARS = [
  "CI_LINUX_RUNNER",
  "CI_DOCKER_LINUX_RUNNER",
  "CI_HEAVY_LINUX_RUNNER",
  "CI_ANDROID_LINUX_RUNNER",
] as const;

const RUNNER_VARS = [...LINUX_RUNNER_VARS, "CI_MACOS_RUNNER"] as const;

interface WorkflowStep {
  id?: string;
  name?: string;
  if?: string;
  uses?: string;
  env?: Record<string, string>;
  with?: Record<string, unknown>;
  run?: string;
}

interface WorkflowService {
  image?: string;
  ports?: Array<string | number>;
}

interface WorkflowJob {
  name?: string;
  needs?: string | string[];
  if?: string;
  env?: Record<string, string>;
  outputs?: Record<string, string>;
  "runs-on"?: unknown;
  services?: Record<string, WorkflowService>;
  steps?: WorkflowStep[];
  uses?: string;
}

interface WorkflowDoc {
  name?: string;
  concurrency?: {
    group?: string;
    "cancel-in-progress"?: unknown;
  };
  on?: {
    pull_request?: {
      paths?: string[];
      types?: string[];
    };
    pull_request_target?: {
      types?: string[];
    };
    merge_group?: unknown;
    push?: unknown;
    schedule?: unknown;
    workflow_dispatch?: unknown;
    workflow_call?: unknown;
  };
  jobs?: Record<string, WorkflowJob>;
}

interface CompositeActionDoc {
  name?: string;
  runs?: {
    using?: string;
    steps?: WorkflowStep[];
  };
}

function readWorkflow(relPath: string): WorkflowDoc {
  return parse(
    readFileSync(path.join(repoRoot, relPath), "utf8"),
  ) as WorkflowDoc;
}

function readCompositeAction(relPath: string): CompositeActionDoc {
  return parse(
    readFileSync(path.join(repoRoot, relPath), "utf8"),
  ) as CompositeActionDoc;
}

// Evaluates the exact subset of GitHub Actions expression syntax used in
// baseline `runs-on` defense-in-depth guards. On public repositories, this
// expression protects unmodified baseline workflows and must be paired with
// repository `approval_policy = all_external_contributors` plus manual review
// of `.github/workflows/**` before approving external fork runs.
function serializeExpressionValue(value: string | null | undefined): string {
  return value === undefined ? "undefined" : JSON.stringify(value);
}

function evaluateRunsOnExpression(
  runsOn: string,
  context: {
    eventName: string;
    headRepoFullName: string | null | undefined;
    repository: string;
    ciLinuxRunner: string | undefined;
    ciDockerLinuxRunner: string | undefined;
    ciHeavyLinuxRunner: string | undefined;
    ciAndroidLinuxRunner: string | undefined;
    ciMacosRunner?: string | undefined;
  },
): string {
  const match = /^\$\{\{\s*([\s\S]+?)\s*\}\}$/.exec(runsOn.trim());
  if (!match) return runsOn;
  let expr = match[1];
  const replacements: Array<[string, string]> = [
    ["github.event_name", JSON.stringify(context.eventName)],
    [
      "github.event.pull_request.head.repo.full_name",
      serializeExpressionValue(context.headRepoFullName),
    ],
    ["github.repository", JSON.stringify(context.repository)],
    [
      "vars.CI_DOCKER_LINUX_RUNNER",
      serializeExpressionValue(context.ciDockerLinuxRunner),
    ],
    [
      "vars.CI_HEAVY_LINUX_RUNNER",
      serializeExpressionValue(context.ciHeavyLinuxRunner),
    ],
    [
      "vars.CI_ANDROID_LINUX_RUNNER",
      serializeExpressionValue(context.ciAndroidLinuxRunner),
    ],
    ["vars.CI_LINUX_RUNNER", serializeExpressionValue(context.ciLinuxRunner)],
    ["vars.CI_MACOS_RUNNER", serializeExpressionValue(context.ciMacosRunner)],
  ];
  for (const [token, literal] of replacements) {
    expr = expr.replaceAll(token, literal);
  }
  // Only allow safe boolean/equality/string-literal tokens before evaluation.
  expect(expr).toMatch(/^[A-Za-z0-9_./:\s"'|&=!()-]+$/);
  const fn = new Function(`return (${expr});`) as () => unknown;
  return String(fn());
}

describe("classify-agent-verification path routing", () => {
  it("routes docs-only, legal, homepage, mobile, evolution, i18n JSON locales, and Atlas metadata PRs to skip", () => {
    const skipScenarios: Array<{ name: string; files: string[] }> = [
      {
        name: "docs-only",
        files: ["docs/index.md", "docs/agent-verification.md", "README.md"],
      },
      {
        name: "legal-files",
        files: ["NOTICE", "LICENSE", "LICENSE.md", "LICENSE-MIT"],
      },
      {
        name: "changelog-and-atlas-manifest",
        files: [
          "docs/changelog/releases.json",
          "apps/web/src/features/evolution-atlas/evolution-manifest.ts",
          "apps/web/src/features/evolution-atlas/evolution-atlas.messages.ts",
          "apps/web/src/features/evolution-atlas/evolution-atlas-storage.ts",
          "apps/web/src/features/evolution-atlas/evolution-atlas-manifest.test.ts",
          "apps/web/src/i18n/locales/zh-CN.json",
        ],
      },
      {
        name: "homepage-only",
        files: [
          "apps/homepage/src/pages/index.astro",
          "apps/homepage/public/robots.txt",
        ],
      },
      {
        name: "mobile-only",
        files: [
          "mobile/internal/client/client.go",
          "mobile/android/app/src/main/kotlin/App.kt",
        ],
      },
      {
        name: "evolution-only",
        files: [
          "evolution/policy.json",
          "evolution/collect-scorecard.mjs",
          "evolution/scorecard.test.mjs",
        ],
      },
      {
        name: "web-i18n-locales-json-only",
        files: [
          "apps/web/src/i18n/locales/zh-CN.json",
          "apps/web/src/i18n/locales/lingerx/atlas-milestones.zh-CN.json",
          "apps/web/src/i18n/locales/agent-layout-examples.json",
          "apps/web/src/i18n/locales/zh-CN.glossary.md",
        ],
      },
      {
        name: "pure-unit-tests-only",
        files: [
          "apps/web/src/features/rooms/sidebar.test.tsx",
          "apps/teamhub/internal/room/service_test.go",
          "apps/desktop/src/main/window-state.test.ts",
          "apps/node-services/src/agent/helper.spec.ts",
        ],
      },
    ];

    for (const scenario of skipScenarios) {
      const result = classifyVerificationRun({
        eventName: "pull_request",
        files: scenario.files,
      });
      expect(result.mode, scenario.name).toBe("skip");
      expect(result.filesCount, scenario.name).toBe(scenario.files.length);
      expect(result.reason, scenario.name).toContain("Skipped");
    }
  });

  it("never skips Web i18n runtime TS/TSX modules outside locales/*.json", () => {
    const i18nRuntimeFiles = [
      "apps/web/src/i18n/language.ts",
      "apps/web/src/i18n/desktop-language.ts",
      "apps/web/src/i18n/messages.ts",
      "apps/web/src/i18n/common.messages.ts",
      "apps/web/src/i18n/zh-cn-shards.ts",
      "apps/web/src/i18n/use-translation.tsx",
      "apps/web/src/i18n/ux-a11y-w1.messages.ts",
      "apps/web/src/i18n/locales/custom-loader.ts",
    ];

    for (const file of i18nRuntimeFiles) {
      const result = classifyVerificationRun({
        eventName: "pull_request",
        files: ["apps/web/src/i18n/locales/zh-CN.json", file],
      });
      expect(result.mode, file).toBe("full");
      expect(result.triggers, file).toContain(file);
    }
  });

  it("routes non-runtime scripts, packages, contracts, and non-verification workflows to quick", () => {
    const quickScenarios: Array<{ name: string; files: string[] }> = [
      {
        name: "contracts-only",
        files: [
          "contracts/openapi/teamhub-public/teamhub-api.openapi.yaml",
          "contracts/generated/typescript/src/index.ts",
        ],
      },
      {
        name: "packages-only",
        files: ["packages/service-kit/src/index.ts"],
      },
      {
        name: "scripts-only",
        files: ["scripts/check-doc-links.mjs", "scripts/ci/changelog.mjs"],
      },
      {
        name: "other-workflows-only",
        files: [
          ".github/workflows/ci.yml",
          ".github/workflows/mobile-ci.yml",
          ".github/workflows/evolution-ratchet.yml",
        ],
      },
      {
        name: "mixed-skip-and-quick",
        files: [
          "README.md",
          "docs/changelog/releases.json",
          "contracts/openapi/components/errors.yaml",
        ],
      },
    ];

    for (const scenario of quickScenarios) {
      const result = classifyVerificationRun({
        eventName: "pull_request",
        files: scenario.files,
      });
      expect(result.mode, scenario.name).toBe("quick");
      expect(result.reason, scenario.name).toContain("verify:quick");
    }
  });

  it("routes runtime code, manifests, E2E specs, formal models, and verification contracts to full", () => {
    const fullFiles = [
      "apps/web/src/features/rooms/chat/composer.tsx",
      "apps/web/src/features/evolution-atlas/evolution-atlas-page.tsx",
      "apps/desktop/src/main/index.ts",
      "apps/teamhub/internal/app/app.go",
      "apps/node-services/src/agent/run-loop.ts",
      "apps/computer/local-daemon/internal/daemon/daemon.go",
      "scripts/verification/plan.mjs",
      "scripts/verification/verification.test.ts",
      "scripts/ci/classify-agent-verification.mjs",
      "scripts/ci/check-changed-files.sh",
      ".github/workflows/agent-verification.yml",
      ".github/actions/setup/action.yml",
      "package.json",
      "pnpm-lock.yaml",
      "pnpm-workspace.yaml",
      "e2e/playwright-config.test.ts",
      "apps/web/e2e/room-document-agent.spec.ts",
      "tests/web-smoke.e2e.ts",
      "evolution/guards/run-tear-suite.mjs",
      "packages/local-installation/src/download.tear.ts",
      "apps/web/src/features/library/use-library-bulk-actions.test.tsx",
      "apps/teamhub/tests/integration/offline_replay_test.go",
      "Makefile",
    ];

    for (const file of fullFiles) {
      const single = classifyVerificationRun({
        eventName: "pull_request",
        files: [file],
      });
      expect(single.mode, file).toBe("full");

      const mixed = classifyVerificationRun({
        eventName: "pull_request",
        files: ["docs/index.md", "contracts/fixtures/example.json", file],
      });
      expect(mixed.mode, `mixed with ${file}`).toBe("full");
      expect(mixed.triggers, `triggers for ${file}`).toContain(file);
    }
  });

  it("fails closed to full on empty lists, diff errors, invalid paths, and non-PR events", () => {
    expect(
      classifyVerificationRun({ eventName: "pull_request", files: [] }).mode,
    ).toBe("full");
    expect(
      classifyVerificationRun({ eventName: "pull_request", files: null }).mode,
    ).toBe("full");
    expect(
      classifyVerificationRun({
        eventName: "pull_request",
        files: ["README.md"],
        diffError: new Error("git diff failed"),
      }).mode,
    ).toBe("full");

    for (const badPath of ["", '"/quoted/file.md"', "../escape.md", "/abs"]) {
      expect(classifyFile(badPath).mode, badPath).toBe("full");
    }

    for (const eventName of [
      "push",
      "merge_group",
      "workflow_dispatch",
      "schedule",
      "",
    ]) {
      const result = classifyVerificationRun({
        eventName,
        files: ["README.md"],
      });
      expect(result.mode, `event=${eventName}`).toBe("full");
    }
  });

  it("runs as a CLI against git diffs and stdin, writing GitHub outputs and failing closed on bad refs", () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), "linger-classify-cli-"));
    try {
      const ghOutput = path.join(tempDir, "github_output.txt");
      const summaryPath = path.join(tempDir, "summary.md");
      const stdinRun = spawnSync(
        process.execPath,
        [
          classifierCli,
          "--event",
          "pull_request",
          "--files-from",
          "-",
          "-z",
          "--github-output",
          ghOutput,
          "--step-summary",
          summaryPath,
          "--format",
          "json",
        ],
        {
          input: "docs/changelog/releases.json\0README.md\0",
          encoding: "utf8",
        },
      );
      expect(stdinRun.status, stdinRun.stderr).toBe(0);
      const parsed = JSON.parse(stdinRun.stdout) as { mode: string };
      expect(parsed.mode).toBe("skip");
      expect(readFileSync(ghOutput, "utf8")).toContain("mode=skip\n");
      expect(readFileSync(summaryPath, "utf8")).toContain(
        "Selected mode**: `skip`",
      );

      // Fail-closed on an unresolvable git base ref.
      const badGitOutput = path.join(tempDir, "bad_git_output.txt");
      const badGitRun = spawnSync(
        process.execPath,
        [
          classifierCli,
          "--event",
          "pull_request",
          "--base",
          "refs/heads/definitely-does-not-exist",
          "--github-output",
          badGitOutput,
          "--format",
          "github",
        ],
        { cwd: repoRoot, encoding: "utf8" },
      );
      expect(badGitRun.status, badGitRun.stderr).toBe(0);
      expect(badGitRun.stdout).toContain("mode=full\n");
      expect(readFileSync(badGitOutput, "utf8")).toContain("mode=full\n");

      // Real temporary git repo with a docs-only PR commit.
      const gitRepo = path.join(tempDir, "repo");
      execFileSync("git", ["init", "-q", gitRepo]);
      const gitEnv = {
        ...process.env,
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.invalid",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.invalid",
      };
      execFileSync(
        "git",
        ["commit", "-q", "--allow-empty", "-m", "chore: base"],
        { cwd: gitRepo, env: gitEnv },
      );
      const baseSha = execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: gitRepo,
        encoding: "utf8",
      }).trim();
      writeFileSync(path.join(gitRepo, "README.md"), "updated\n");
      execFileSync("git", ["add", "README.md"], { cwd: gitRepo });
      execFileSync("git", ["commit", "-q", "-m", "docs: update readme"], {
        cwd: gitRepo,
        env: gitEnv,
      });

      const gitRun = spawnSync(
        process.execPath,
        [
          classifierCli,
          "--event",
          "pull_request",
          "--base",
          baseSha,
          "--repo-root",
          gitRepo,
          "--format",
          "json",
        ],
        { encoding: "utf8" },
      );
      expect(gitRun.status, gitRun.stderr).toBe(0);
      expect((JSON.parse(gitRun.stdout) as { mode: string }).mode).toBe("skip");

      expect(
        parseFileListInput("a.md\0b.md\0", { nullDelimited: true }),
      ).toEqual(["a.md", "b.md"]);
      expect(
        formatGithubOutputs(
          classifyVerificationRun({
            eventName: "pull_request",
            files: ["README.md"],
          }),
        ),
      ).toContain("mode=skip");
      expect(
        formatStepSummary(
          classifyVerificationRun({
            eventName: "pull_request",
            files: [
              "contracts/openapi/teamhub-public/teamhub-api.openapi.yaml",
            ],
          }),
        ),
      ).toContain("Selected mode**: `quick`");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("resolves stale pull_request base.sha to HEAD^1 on synthetic PR merges while failing closed on contributor merges", () => {
    const tempDir = mkdtempSync(
      path.join(tmpdir(), "linger-classify-stale-base-"),
    );
    const cleanEnv = Object.fromEntries(
      Object.entries(process.env).filter(
        ([name]) =>
          ![
            "GITHUB_REF",
            "GITHUB_SHA",
            "GITHUB_EVENT_NAME",
            "GITHUB_EVENT_PATH",
            "PR_HEAD_SHA",
            "BASE",
          ].includes(name),
      ),
    );
    const gitEnv = {
      ...cleanEnv,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.invalid",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.invalid",
    };
    const git = (cwd: string, ...args: string[]) =>
      execFileSync("git", args, { cwd, env: gitEnv, encoding: "utf8" }).trim();

    try {
      const repo = path.join(tempDir, "repo");
      execFileSync("git", ["init", "-q", "-b", "main", repo], { env: gitEnv });
      writeFileSync(path.join(repo, "README.md"), "base\n");
      git(repo, "add", "README.md");
      git(repo, "commit", "-q", "-m", "chore: base");
      const staleBase = git(repo, "rev-parse", "HEAD");

      // Docs-only PR branched from staleBase.
      git(repo, "checkout", "-q", "-b", "docs-pr");
      writeFileSync(path.join(repo, "README.md"), "docs pr update\n");
      git(repo, "add", "README.md");
      git(repo, "commit", "-q", "-m", "docs: update readme");
      const docsPrHead = git(repo, "rev-parse", "HEAD");

      // Advance main with runtime Web edits (would force `full` if swept in).
      git(repo, "checkout", "-q", "main");
      mkdirSync(path.join(repo, "apps/web/src"), { recursive: true });
      for (let i = 0; i < 5; i += 1) {
        writeFileSync(
          path.join(repo, `apps/web/src/main-${i}.ts`),
          `export const v = ${i};\n`,
        );
        git(repo, "add", ".");
        git(repo, "commit", "-q", "-m", `feat: main runtime ${i}`);
      }
      const mainTip = git(repo, "rev-parse", "HEAD");

      // Synthetic refs/pull/2499/merge (parent1 = live main, parent2 = docsPrHead).
      git(repo, "checkout", "-q", "--detach", mainTip);
      git(
        repo,
        "merge",
        "-q",
        "--no-ff",
        docsPrHead,
        "-m",
        `Merge ${docsPrHead} into ${mainTip}`,
      );
      const mergeHead = git(repo, "rev-parse", "HEAD");
      git(repo, "update-ref", "refs/remotes/pull/2499/merge", mergeHead);

      // Direct helper with PR_HEAD_SHA.
      const resolved = resolveEffectiveBaseForGit({
        base: staleBase,
        head: "HEAD",
        cwd: repo,
        env: cleanEnv,
        prHeadSha: docsPrHead,
      });
      expect(resolved).toEqual({
        base: staleBase,
        effectiveBase: mainTip,
        head: mergeHead,
        adjusted: true,
      });
      expect(
        listChangedFilesFromGit({
          base: staleBase,
          head: "HEAD",
          cwd: repo,
          env: cleanEnv,
          prHeadSha: docsPrHead,
        }),
      ).toEqual(["README.md"]);

      // CLI with stale --base and --pr-head classifies as skip instead of full.
      const cliByPrHead = spawnSync(
        process.execPath,
        [
          classifierCli,
          "--event",
          "pull_request",
          "--base",
          staleBase,
          "--pr-head",
          docsPrHead,
          "--repo-root",
          repo,
          "--format",
          "json",
        ],
        { env: cleanEnv, encoding: "utf8" },
      );
      expect(cliByPrHead.status, cliByPrHead.stderr).toBe(0);
      expect(JSON.parse(cliByPrHead.stdout)).toMatchObject({
        mode: "skip",
        filesCount: 1,
      });
      expect(cliByPrHead.stderr).toContain(
        `BASE=${staleBase} EFFECTIVE_BASE=${mainTip} HEAD=${mergeHead}`,
      );

      // CLI with GITHUB_REF=refs/pull/2499/merge (without --pr-head) also resolves.
      const cliByRef = spawnSync(
        process.execPath,
        [
          classifierCli,
          "--event",
          "pull_request",
          "--base",
          staleBase,
          "--repo-root",
          repo,
          "--format",
          "json",
        ],
        {
          env: {
            ...cleanEnv,
            GITHUB_REF: "refs/pull/2499/merge",
            GITHUB_EVENT_NAME: "pull_request",
            GITHUB_SHA: mergeHead,
          },
          encoding: "utf8",
        },
      );
      expect(cliByRef.status, cliByRef.stderr).toBe(0);
      expect(JSON.parse(cliByRef.stdout)).toMatchObject({
        mode: "skip",
        filesCount: 1,
      });

      // Contributor `git merge main` commit on a runtime PR MUST fail closed:
      // HEAD^1 is the PR's runtime commit, HEAD^2 is main; must NOT drop HEAD^1.
      git(repo, "checkout", "-q", "-b", "runtime-pr", staleBase);
      mkdirSync(path.join(repo, "apps/web/src"), { recursive: true });
      writeFileSync(
        path.join(repo, "apps/web/src/pr-runtime.ts"),
        "export const runtime = true;\n",
      );
      git(repo, "add", ".");
      git(repo, "commit", "-q", "-m", "feat: runtime edit");
      git(repo, "merge", "-q", "--no-ff", mainTip, "-m", "chore: merge main");
      const contributorMergeHead = git(repo, "rev-parse", "HEAD");

      const contributorRun = spawnSync(
        process.execPath,
        [
          classifierCli,
          "--event",
          "pull_request",
          "--base",
          staleBase,
          "--pr-head",
          contributorMergeHead,
          "--repo-root",
          repo,
          "--format",
          "json",
        ],
        {
          env: {
            ...cleanEnv,
            GITHUB_REF: "refs/pull/2499/merge",
            GITHUB_EVENT_NAME: "pull_request",
            GITHUB_SHA: contributorMergeHead,
          },
          encoding: "utf8",
        },
      );
      expect(contributorRun.status, contributorRun.stderr).toBe(0);
      const contributorParsed = JSON.parse(contributorRun.stdout) as {
        mode: string;
        triggers: string[];
      };
      expect(contributorParsed.mode).toBe("full");
      expect(contributorParsed.triggers).toContain(
        "apps/web/src/pr-runtime.ts",
      );

      // Bare GITHUB_REF=refs/pull/123/merge alone (no merge ref, GITHUB_SHA, or
      // PR_HEAD_SHA) MUST fail closed and keep the runtime file.
      const bareRefRun = spawnSync(
        process.execPath,
        [
          classifierCli,
          "--event",
          "pull_request",
          "--base",
          staleBase,
          "--repo-root",
          repo,
          "--format",
          "json",
        ],
        {
          env: {
            ...cleanEnv,
            GITHUB_REF: "refs/pull/123/merge",
            GITHUB_EVENT_NAME: "pull_request",
          },
          encoding: "utf8",
        },
      );
      expect(bareRefRun.status, bareRefRun.stderr).toBe(0);
      const bareRefParsed = JSON.parse(bareRefRun.stdout) as {
        mode: string;
        triggers: string[];
      };
      expect(bareRefParsed.mode).toBe("full");
      expect(bareRefParsed.triggers).toContain("apps/web/src/pr-runtime.ts");

      // Symbolic PR_HEAD_SHA=main MUST fail closed (strict 40-hex OID required).
      const symbolicPrHeadRun = spawnSync(
        process.execPath,
        [
          classifierCli,
          "--event",
          "pull_request",
          "--base",
          staleBase,
          "--pr-head",
          "main",
          "--repo-root",
          repo,
          "--format",
          "json",
        ],
        {
          env: {
            ...cleanEnv,
            GITHUB_REF: "refs/pull/123/merge",
            GITHUB_EVENT_NAME: "pull_request",
            GITHUB_SHA: contributorMergeHead,
          },
          encoding: "utf8",
        },
      );
      expect(symbolicPrHeadRun.status, symbolicPrHeadRun.stderr).toBe(0);
      const symbolicParsed = JSON.parse(symbolicPrHeadRun.stdout) as {
        mode: string;
        triggers: string[];
      };
      expect(symbolicParsed.mode).toBe("full");
      expect(symbolicParsed.triggers).toContain("apps/web/src/pr-runtime.ts");

      // Conflicting GITHUB_SHA alongside a valid 40-hex PR_HEAD_SHA MUST fail closed.
      const conflictingSha = resolveEffectiveBaseForGit({
        base: staleBase,
        head: contributorMergeHead,
        cwd: repo,
        env: {
          ...cleanEnv,
          GITHUB_REF: "refs/pull/123/merge",
          GITHUB_EVENT_NAME: "pull_request",
          GITHUB_SHA: "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
        },
        prHeadSha: mainTip,
      });
      expect(conflictingSha.adjusted).toBe(false);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("keeps runtime changes on a pinned rerun when moving main merged and reverted an earlier PR commit (pinned-57)", () => {
    const tempDir = mkdtempSync(
      path.join(tmpdir(), "linger-classify-pinned-57-"),
    );
    const cleanEnv = Object.fromEntries(
      Object.entries(process.env).filter(
        ([name]) =>
          ![
            "GITHUB_REF",
            "GITHUB_SHA",
            "GITHUB_EVENT_NAME",
            "GITHUB_EVENT_PATH",
            "PR_HEAD_SHA",
            "BASE",
          ].includes(name),
      ),
    );
    const gitEnv = {
      ...cleanEnv,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.invalid",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.invalid",
    };
    const git = (cwd: string, ...args: string[]) =>
      execFileSync("git", args, { cwd, env: gitEnv, encoding: "utf8" }).trim();

    try {
      const repo = path.join(tempDir, "repo");
      execFileSync("git", ["init", "-q", "-b", "main", repo], { env: gitEnv });
      writeFileSync(path.join(repo, "README.md"), "base\n");
      git(repo, "add", ".");
      git(repo, "commit", "-q", "-m", "chore: initial");
      const eventBase = git(repo, "rev-parse", "HEAD");

      writeFileSync(path.join(repo, "README.md"), "main A\n");
      git(repo, "add", ".");
      git(repo, "commit", "-q", "-m", "chore: main A");
      const mergeParentA = git(repo, "rev-parse", "HEAD");

      // PR commits: runtime P followed by docs Q.
      git(repo, "checkout", "-q", "-b", "feat/pinned-57", mergeParentA);
      mkdirSync(path.join(repo, "apps/web/src"), { recursive: true });
      writeFileSync(
        path.join(repo, "apps/web/src/example.ts"),
        "export const example = 1;\n",
      );
      git(repo, "add", ".");
      git(repo, "commit", "-q", "-m", "feat: runtime P");
      const runtimeCommitP = git(repo, "rev-parse", "HEAD");

      writeFileSync(path.join(repo, "README.md"), "docs Q\n");
      git(repo, "add", ".");
      git(repo, "commit", "-q", "-m", "docs: Q");
      const prHeadQ = git(repo, "rev-parse", "HEAD");

      // Pinned synthetic PR merge M = merge(A, Q).
      git(repo, "checkout", "-q", "--detach", mergeParentA);
      git(
        repo,
        "merge",
        "-q",
        "--no-ff",
        prHeadQ,
        "-m",
        `Merge ${prHeadQ} into ${mergeParentA}`,
      );
      const pinnedMergeM = git(repo, "rev-parse", "HEAD");
      git(repo, "update-ref", "refs/remotes/pull/2499/merge", pinnedMergeM);

      // Advance main 55 unrelated commits, merge P, then revert P.
      git(repo, "checkout", "-q", "main");
      mkdirSync(path.join(repo, "docs"), { recursive: true });
      for (let i = 0; i < 55; i += 1) {
        writeFileSync(
          path.join(repo, `docs/unrelated-${String(i).padStart(2, "0")}.md`),
          `note ${i}\n`,
        );
        git(repo, "add", ".");
        git(repo, "commit", "-q", "-m", `docs: unrelated ${i}`);
      }
      git(repo, "merge", "-q", "--no-ff", runtimeCommitP, "-m", "merge: P");
      git(repo, "revert", "--no-edit", runtimeCommitP);
      const movingMainTip = git(repo, "rev-parse", "HEAD");
      expect(git(repo, "merge-base", movingMainTip, pinnedMergeM)).toBe(
        runtimeCommitP,
      );

      // Check out pinned merge M as actions/checkout@v7 does on rerun.
      git(repo, "checkout", "-q", "--detach", pinnedMergeM);

      const rerunEnv = {
        ...cleanEnv,
        GITHUB_REF: "refs/pull/2499/merge",
        GITHUB_EVENT_NAME: "pull_request",
        GITHUB_SHA: pinnedMergeM,
      };

      for (const baseInput of [eventBase, movingMainTip, "main"]) {
        const cli = spawnSync(
          process.execPath,
          [
            classifierCli,
            "--event",
            "pull_request",
            "--base",
            baseInput,
            "--pr-head",
            prHeadQ,
            "--repo-root",
            repo,
            "--format",
            "json",
          ],
          { env: rerunEnv, encoding: "utf8" },
        );
        expect(cli.status, `base=${baseInput}: ${cli.stderr}`).toBe(0);
        const parsed = JSON.parse(cli.stdout) as {
          mode: string;
          filesCount: number;
          triggers: string[];
        };
        expect(parsed.mode, `base=${baseInput}`).toBe("full");
        expect(parsed.filesCount, `base=${baseInput}`).toBe(2);
        expect(parsed.triggers, `base=${baseInput}`).toContain(
          "apps/web/src/example.ts",
        );
        expect(cli.stderr, `base=${baseInput}`).toContain(
          `BASE=${baseInput} EFFECTIVE_BASE=${mergeParentA} HEAD=${pinnedMergeM}`,
        );
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe("public-repo self-hosted runner defense-in-depth & workflow fast-track invariants", () => {
  const workflowFiles = readdirSync(path.join(repoRoot, ".github/workflows"))
    .filter((name) => name.endsWith(".yml") || name.endsWith(".yaml"))
    .sort();

  const runnerContextBase = {
    repository: "oldwinter/linger",
    ciLinuxRunner: "self-hosted-185",
    ciDockerLinuxRunner: "self-hosted-185-docker",
    ciHeavyLinuxRunner: "self-hosted-heavy",
    ciAndroidLinuxRunner: "self-hosted-android",
    ciMacosRunner: "self-hosted-macos-arm64",
  };

  it("enforces same-repo baseline guard on every runs-on referencing any CI_*_RUNNER variable", () => {
    // Explicit independent allowlist of Linux runner-var jobs whose hosted
    // fallback is ubuntu-24.04 (every other Linux runner-var job must fall back
    // to ubuntu-latest, and CI_MACOS_RUNNER jobs must fall back to macos-26-intel).
    const expectedUbuntu2404RunnerJobs = new Set([
      "mobile-ci.yml:changes",
      "mobile-ci.yml:mobile-go-test",
      "mobile-ci.yml:mobile-android-debug",
      "mobile-ci.yml:mobile-android-release",
      "mobile-ci.yml:desktop-companion-check",
      "mobile-ci.yml:companion-cross-stack-e2e",
    ]);
    const seenUbuntu2404RunnerJobs = new Set<string>();
    let checkedRunnerJobs = 0;

    for (const file of workflowFiles) {
      const relPath = `.github/workflows/${file}`;
      const rawText = readFileSync(path.join(repoRoot, relPath), "utf8");
      for (const [index, line] of rawText.split("\n").entries()) {
        if (
          /^\s*runs-on:/.test(line) &&
          RUNNER_VARS.some((v) => line.includes(v))
        ) {
          expect(
            line,
            `${relPath}:${index + 1} missing same-repo PR guard`,
          ).toContain(SAME_REPO_GUARD);
        }
      }

      const workflow = readWorkflow(relPath);
      for (const [jobId, job] of Object.entries(workflow.jobs ?? {})) {
        const runsOn = String(job["runs-on"] ?? "");
        const matchedVar = RUNNER_VARS.find((v) => runsOn.includes(v));
        if (!matchedVar) {
          continue;
        }
        checkedRunnerJobs += 1;
        expect(runsOn, `${relPath}:${jobId}`).toContain(SAME_REPO_GUARD);

        const jobKey = `${file}:${jobId}`;
        let expectedFallback: string;
        if (matchedVar === "CI_MACOS_RUNNER") {
          expectedFallback = "macos-26-intel";
        } else if (expectedUbuntu2404RunnerJobs.has(jobKey)) {
          seenUbuntu2404RunnerJobs.add(jobKey);
          expectedFallback = "ubuntu-24.04";
        } else {
          expectedFallback = "ubuntu-latest";
        }
        const expectedSelfHostedByVar: Record<
          (typeof RUNNER_VARS)[number],
          string
        > = {
          CI_LINUX_RUNNER: runnerContextBase.ciLinuxRunner,
          CI_DOCKER_LINUX_RUNNER: runnerContextBase.ciDockerLinuxRunner,
          CI_HEAVY_LINUX_RUNNER: runnerContextBase.ciHeavyLinuxRunner,
          CI_ANDROID_LINUX_RUNNER: runnerContextBase.ciAndroidLinuxRunner,
          CI_MACOS_RUNNER: runnerContextBase.ciMacosRunner,
        };
        const expectedSelfHosted = expectedSelfHostedByVar[matchedVar];

        // Unmodified baseline workflow: external fork pull_request falls back to GitHub-hosted.
        expect(
          evaluateRunsOnExpression(runsOn, {
            ...runnerContextBase,
            eventName: "pull_request",
            headRepoFullName: "external-contributor/linger",
          }),
          `${relPath}:${jobId} external fork pull_request`,
        ).toBe(expectedFallback);

        // Unmodified baseline workflow: external fork pull_request_target falls back to GitHub-hosted.
        expect(
          evaluateRunsOnExpression(runsOn, {
            ...runnerContextBase,
            eventName: "pull_request_target",
            headRepoFullName: "external-contributor/linger",
          }),
          `${relPath}:${jobId} external fork pull_request_target`,
        ).toBe(expectedFallback);

        // Deleted fork (empty, null, or missing head repo) falls back to GitHub-hosted.
        for (const deletedHeadRepo of ["", null, undefined] as const) {
          expect(
            evaluateRunsOnExpression(runsOn, {
              ...runnerContextBase,
              eventName: "pull_request",
              headRepoFullName: deletedHeadRepo,
            }),
            `${relPath}:${jobId} deleted fork pull_request (${String(deletedHeadRepo)})`,
          ).toBe(expectedFallback);
        }

        // Same-repo PR routes to the configured runner pool when set.
        expect(
          evaluateRunsOnExpression(runsOn, {
            ...runnerContextBase,
            eventName: "pull_request",
            headRepoFullName: "oldwinter/linger",
          }),
          `${relPath}:${jobId} same-repo pull_request`,
        ).toBe(expectedSelfHosted);

        // Same-repo PR with empty or unset variable falls back identically to original hosted runner.
        for (const emptyVarValue of ["", undefined] as const) {
          expect(
            evaluateRunsOnExpression(runsOn, {
              eventName: "pull_request",
              headRepoFullName: "oldwinter/linger",
              repository: "oldwinter/linger",
              ciLinuxRunner: emptyVarValue,
              ciDockerLinuxRunner: emptyVarValue,
              ciHeavyLinuxRunner: emptyVarValue,
              ciAndroidLinuxRunner: emptyVarValue,
              ciMacosRunner: emptyVarValue,
            }),
            `${relPath}:${jobId} empty/unset variable fallback (${String(emptyVarValue)})`,
          ).toBe(expectedFallback);
        }

        // Trusted mainline events route to self-hosted when variable is set.
        for (const trustedEvent of [
          "push",
          "workflow_dispatch",
          "merge_group",
        ]) {
          expect(
            evaluateRunsOnExpression(runsOn, {
              ...runnerContextBase,
              eventName: trustedEvent,
              headRepoFullName: "",
            }),
            `${relPath}:${jobId} ${trustedEvent}`,
          ).toBe(expectedSelfHosted);
        }
      }
    }

    // Pool distribution across all 37 gated jobs (35 Linux + 2 macOS):
    // - CI_LINUX_RUNNER: 16 (10 ci.yml + 2 evolution-ratchet + 4 mobile-ci;
    //   ci.yml:changes and agent-contract-review.yml:review run on ubuntu-slim)
    // - CI_DOCKER_LINUX_RUNNER: 3 (2 ci.yml + 1 p0-agent-runtime-gate)
    // - CI_HEAVY_LINUX_RUNNER: 14 (12 ci.yml heavy/OS/CPU-latency-sensitive
    //   + 2 agent-verification classify-and-quick & verify-full)
    // - CI_ANDROID_LINUX_RUNNER: 2 (2 mobile-ci Android SDK jobs)
    // - CI_MACOS_RUNNER: 2 (1 p0-agent-runtime-gate + 1 web-installer)
    expect(checkedRunnerJobs).toBe(37);
    expect([...seenUbuntu2404RunnerJobs].sort()).toEqual(
      [...expectedUbuntu2404RunnerJobs].sort(),
    );
  });

  it("runs agent-contract-review.yml on ubuntu-slim with draft guard and cancel-in-progress concurrency", () => {
    const wf = readWorkflow(".github/workflows/agent-contract-review.yml");
    expect(wf.jobs?.review?.["runs-on"]).toBe("ubuntu-slim");
    expect(String(wf.jobs?.review?.if ?? "")).toContain("draft != true");
    expect(wf.on?.pull_request_target?.types).toEqual(
      expect.arrayContaining(["ready_for_review", "converted_to_draft"]),
    );
    expect(wf.concurrency?.["cancel-in-progress"]).toBe(true);
    expect(String(wf.concurrency?.group ?? "")).toContain(
      "agent-contract-review-",
    );
  });

  it("separates Docker, Android SDK, heavy Linux, and macOS pools while leaving Windows untouched", () => {
    const ci = readWorkflow(".github/workflows/ci.yml");
    const p0 = readWorkflow(".github/workflows/p0-agent-runtime-gate.yml");
    const mobile = readWorkflow(".github/workflows/mobile-ci.yml");
    const agentVerify = readWorkflow(
      ".github/workflows/agent-verification.yml",
    );
    const webInstaller = readWorkflow(".github/workflows/web-installer.yml");

    // Docker Postgres service jobs -> CI_DOCKER_LINUX_RUNNER + dynamic port 5432.
    for (const [label, job] of [
      ["ci.yml:node_services_postgres", ci.jobs?.node_services_postgres],
      ["ci.yml:teamhub_migrations", ci.jobs?.teamhub_migrations],
      ["p0-agent-runtime-gate.yml:linux", p0.jobs?.["p0-agent-runtime-linux"]],
    ] as const) {
      expect(job, label).toBeDefined();
      expect(job?.services?.postgres, label).toBeDefined();
      expect(String(job?.["runs-on"] ?? ""), label).toContain(
        "vars.CI_DOCKER_LINUX_RUNNER",
      );
      expect(String(job?.["runs-on"] ?? ""), label).not.toContain(
        "vars.CI_LINUX_RUNNER",
      );
      expect(job?.services?.postgres?.ports, label).toEqual([5432]);
    }

    // node_services_postgres keeps static default URLs at job env (required by
    // apps/node-services/tests/check-command.test.ts) and overrides them at
    // runtime with the dynamically mapped port via GITHUB_ENV.
    const nsPgJob = ci.jobs?.node_services_postgres;
    expect(nsPgJob?.env?.MEMORY_CHUNK_TEST_DATABASE_URL).toMatch(
      /^postgres:\/\//,
    );
    expect(nsPgJob?.env?.MEMORY_SOURCE_TEST_DATABASE_URL).toMatch(
      /^postgres:\/\//,
    );
    const nsPgExportStep = (nsPgJob?.steps ?? []).find((s) =>
      String(s.run ?? "").includes("MEMORY_CHUNK_TEST_DATABASE_URL="),
    );
    expect(nsPgExportStep?.env?.POSTGRES_PORT).toBe(
      "${{ job.services.postgres.ports['5432'] }}",
    );

    // Heavy / Ubuntu-24.04-FFmpeg / CPU-latency-sensitive ci.yml jobs -> CI_HEAVY_LINUX_RUNNER.
    const heavyCiJobs = [
      "repository-gate",
      "packages",
      "contracts",
      "teamhub_static",
      "web-lint",
      "web-typecheck-doctor",
      "web-build",
      "web-tests",
      "desktop",
      "voice_runtime",
      "computer_go_lint_race",
      "computer_go_unit",
    ] as const;
    for (const jobId of heavyCiJobs) {
      const runsOn = String(ci.jobs?.[jobId]?.["runs-on"] ?? "");
      expect(runsOn, `ci.yml:${jobId}`).toContain("vars.CI_HEAVY_LINUX_RUNNER");
      expect(runsOn, `ci.yml:${jobId}`).not.toContain("vars.CI_LINUX_RUNNER");
      expect(runsOn, `ci.yml:${jobId}`).toContain("'ubuntu-latest'");
    }

    // Control-plane path filter runs on ubuntu-slim off the 185 self-hosted pool.
    expect(ci.jobs?.changes?.["runs-on"]).toBe("ubuntu-slim");
    expect(ci.jobs?.changes?.outputs?.formal).toBe(
      "${{ steps.filter.outputs.formal }}",
    );

    // repository-gate depends on changes and must fail closed as its very first
    // step if the path filter did not succeed, preventing a green required check
    // from bypassing downstream app gates or dropping cumulative main diff base.
    const repoGate = ci.jobs?.["repository-gate"];
    expect(repoGate?.needs).toBe("changes");
    expect(String(repoGate?.if ?? "")).toContain("!cancelled()");
    expect(String(repoGate?.if ?? "")).toContain("draft != true");
    const repoGateFailClosedStep = repoGate?.steps?.[0];
    expect(repoGateFailClosedStep?.name).toBe(
      "Fail when the path filter failed",
    );
    expect(repoGateFailClosedStep?.if).toBe(
      "needs.changes.result != 'success'",
    );
    expect(repoGateFailClosedStep?.env?.CHANGES_RESULT).toBe(
      "${{ needs.changes.result }}",
    );
    expect(String(repoGateFailClosedStep?.run ?? "")).toContain("exit 1");

    // Lightweight / backend / gate ci.yml jobs stay on CI_LINUX_RUNNER.
    for (const jobId of [
      "node_services_static",
      "node_services_tests",
      "tear",
      "teamhub_cli",
      "chrome_extension",
      "installer",
      "teamhub_test",
      "relay",
      "companion_cloud",
      "computer_ts_compat",
    ] as const) {
      const runsOn = String(ci.jobs?.[jobId]?.["runs-on"] ?? "");
      expect(runsOn, `ci.yml:${jobId}`).toContain("vars.CI_LINUX_RUNNER");
      expect(runsOn, `ci.yml:${jobId}`).not.toContain(
        "vars.CI_HEAVY_LINUX_RUNNER",
      );
    }

    // Android SDK jobs -> CI_ANDROID_LINUX_RUNNER (never CI_LINUX_RUNNER); pure Go mobile stays on CI_LINUX_RUNNER.
    for (const jobId of ["mobile-android-debug", "mobile-android-release"]) {
      const runsOn = String(mobile.jobs?.[jobId]?.["runs-on"] ?? "");
      expect(runsOn, jobId).toContain("vars.CI_ANDROID_LINUX_RUNNER");
      expect(runsOn, jobId).not.toContain("vars.CI_LINUX_RUNNER");
      expect(runsOn, jobId).toContain("'ubuntu-24.04'");
    }
    expect(
      String(mobile.jobs?.["mobile-go-test"]?.["runs-on"] ?? ""),
    ).toContain("vars.CI_LINUX_RUNNER");

    // Agent verification classify-and-quick (120s static timeout) & verify-full -> CI_HEAVY_LINUX_RUNNER.
    for (const jobId of ["classify-and-quick", "verify-full"] as const) {
      const runsOn = String(agentVerify.jobs?.[jobId]?.["runs-on"] ?? "");
      expect(runsOn, `agent-verification.yml:${jobId}`).toContain(
        "vars.CI_HEAVY_LINUX_RUNNER",
      );
      expect(runsOn, `agent-verification.yml:${jobId}`).not.toContain(
        "vars.CI_LINUX_RUNNER",
      );
    }

    // Exact 5-pool count across all 7 routed workflows:
    // 35 Linux (16 + 3 + 14 + 2) + 2 macOS = 37.
    const counts: Record<(typeof RUNNER_VARS)[number], number> = {
      CI_LINUX_RUNNER: 0,
      CI_DOCKER_LINUX_RUNNER: 0,
      CI_HEAVY_LINUX_RUNNER: 0,
      CI_ANDROID_LINUX_RUNNER: 0,
      CI_MACOS_RUNNER: 0,
    };
    for (const file of workflowFiles) {
      const wf = readWorkflow(`.github/workflows/${file}`);
      for (const job of Object.values(wf.jobs ?? {})) {
        const runsOn = String(job["runs-on"] ?? "");
        const matched = RUNNER_VARS.find((v) => runsOn.includes(v));
        if (matched) counts[matched] += 1;
      }
    }
    expect(counts).toEqual({
      CI_LINUX_RUNNER: 16,
      CI_DOCKER_LINUX_RUNNER: 3,
      CI_HEAVY_LINUX_RUNNER: 14,
      CI_ANDROID_LINUX_RUNNER: 2,
      CI_MACOS_RUNNER: 2,
    });

    // Windows and unrouted web-installer jobs keep their explicit GitHub-hosted defaults.
    expect(ci.jobs?.computer_go_windows?.["runs-on"]).toBe("windows-latest");
    expect(ci.jobs?.teamhub_cli_windows?.["runs-on"]).toBe("windows-latest");
    expect(webInstaller.jobs?.["verify-linux"]?.["runs-on"]).toBe(
      "ubuntu-24.04",
    );
    expect(webInstaller.jobs?.["verify-windows"]?.["runs-on"]).toBe(
      "windows-latest",
    );
  });

  it("guards CI_MACOS_RUNNER with macos-26-intel fallback on macOS gate jobs and skips caches on self-hosted macOS runners", () => {
    const p0 = readWorkflow(".github/workflows/p0-agent-runtime-gate.yml");
    const webInstaller = readWorkflow(".github/workflows/web-installer.yml");
    const expectedMacosRunsOn =
      "${{ (github.event_name == 'push' || github.event_name == 'workflow_dispatch' || github.event_name == 'merge_group' || (github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name == github.repository)) && vars.CI_MACOS_RUNNER || 'macos-26-intel' }}";

    const macosGateJobs = [
      [
        "p0-agent-runtime-gate.yml:p0-agent-runtime-macos",
        p0.jobs?.["p0-agent-runtime-macos"],
      ],
      ["web-installer.yml:verify-macos", webInstaller.jobs?.["verify-macos"]],
    ] as const;

    for (const [label, job] of macosGateJobs) {
      expect(job, label).toBeDefined();
      const runsOn = String(job?.["runs-on"] ?? "");
      expect(runsOn, label).toBe(expectedMacosRunsOn);
      expect(runsOn, label).toContain(SAME_REPO_GUARD);
      expect(runsOn, label).toContain("vars.CI_MACOS_RUNNER");
      expect(runsOn, label).toContain("'macos-26-intel'");
      expect(runsOn, label).not.toContain("'macos-26'");
      for (const linuxVar of LINUX_RUNNER_VARS) {
        expect(runsOn, `${label} must not reference ${linuxVar}`).not.toContain(
          `vars.${linuxVar}`,
        );
      }

      // Trusted same-repo sources honor non-empty vars.CI_MACOS_RUNNER.
      for (const trustedEvent of [
        "push",
        "workflow_dispatch",
        "merge_group",
      ] as const) {
        expect(
          evaluateRunsOnExpression(runsOn, {
            ...runnerContextBase,
            eventName: trustedEvent,
            headRepoFullName: "",
          }),
          `${label} ${trustedEvent} with CI_MACOS_RUNNER`,
        ).toBe(runnerContextBase.ciMacosRunner);
      }
      expect(
        evaluateRunsOnExpression(runsOn, {
          ...runnerContextBase,
          eventName: "pull_request",
          headRepoFullName: "oldwinter/linger",
        }),
        `${label} same-repo pull_request with CI_MACOS_RUNNER`,
      ).toBe(runnerContextBase.ciMacosRunner);

      // Unset or empty vars.CI_MACOS_RUNNER falls back to macos-26-intel across trusted sources.
      for (const emptyMacosVar of ["", undefined] as const) {
        for (const [eventName, headRepoFullName] of [
          ["push", ""],
          ["workflow_dispatch", ""],
          ["merge_group", ""],
          ["pull_request", "oldwinter/linger"],
        ] as const) {
          expect(
            evaluateRunsOnExpression(runsOn, {
              ...runnerContextBase,
              ciMacosRunner: emptyMacosVar,
              eventName,
              headRepoFullName,
            }),
            `${label} ${eventName} with CI_MACOS_RUNNER=${String(emptyMacosVar)}`,
          ).toBe("macos-26-intel");
        }
      }

      // External fork and deleted-fork (null/missing/empty head.repo) PRs always
      // fall back to macos-26-intel even when vars.CI_MACOS_RUNNER is set.
      for (const untrustedHeadRepo of [
        "external-contributor/linger",
        "",
        null,
        undefined,
      ] as const) {
        expect(
          evaluateRunsOnExpression(runsOn, {
            ...runnerContextBase,
            eventName: "pull_request",
            headRepoFullName: untrustedHeadRepo,
          }),
          `${label} untrusted pull_request head.repo=${String(untrustedHeadRepo)}`,
        ).toBe("macos-26-intel");
      }
      expect(
        evaluateRunsOnExpression(runsOn, {
          ...runnerContextBase,
          eventName: "pull_request_target",
          headRepoFullName: "external-contributor/linger",
        }),
        `${label} external fork pull_request_target`,
      ).toBe("macos-26-intel");
    }

    // Both macOS gate jobs invoke ./.github/actions/setup; all direct
    // actions/cache/{restore,save}@v6 steps in p0-agent-runtime-macos must
    // enforce exact self-hosted skip conditions (matching p0-agent-runtime-linux),
    // and web-installer.yml:verify-macos must not add unguarded direct cache steps.
    const macSteps = p0.jobs?.["p0-agent-runtime-macos"]?.steps ?? [];
    expect(
      macSteps.some((step) => step.uses === "./.github/actions/setup"),
    ).toBe(true);
    const macCacheRestoreSteps = macSteps.filter((step) =>
      String(step.uses ?? "").startsWith("actions/cache/restore@"),
    );
    const macCacheSaveSteps = macSteps.filter((step) =>
      String(step.uses ?? "").startsWith("actions/cache/save@"),
    );
    const allMacCacheSteps = macSteps.filter((step) =>
      String(step.uses ?? "").startsWith("actions/cache"),
    );
    expect(macCacheRestoreSteps).toHaveLength(2);
    expect(macCacheSaveSteps).toHaveLength(2);
    expect(allMacCacheSteps).toHaveLength(4);
    expect(
      macCacheRestoreSteps.map((step) => ({
        path: String(step.with?.path ?? ""),
        if: String(step.if ?? ""),
      })),
    ).toEqual([
      {
        path: "~/go/pkg/mod",
        if: "runner.environment != 'self-hosted'",
      },
      {
        path: "~/Library/Caches/go-build",
        if: "runner.environment != 'self-hosted'",
      },
    ]);
    expect(
      macCacheSaveSteps.map((step) => ({
        path: String(step.with?.path ?? ""),
        if: String(step.if ?? ""),
      })),
    ).toEqual([
      {
        path: "~/go/pkg/mod",
        if: "success() && runner.environment != 'self-hosted' && github.event_name == 'push' && github.ref == 'refs/heads/main' && steps.gomod.outputs.cache-hit != 'true'",
      },
      {
        path: "~/Library/Caches/go-build",
        if: "${{ !cancelled() && runner.environment != 'self-hosted' && github.event_name == 'push' && github.ref == 'refs/heads/main' }}",
      },
    ]);

    const webInstallerMacSteps =
      webInstaller.jobs?.["verify-macos"]?.steps ?? [];
    expect(
      webInstallerMacSteps.some(
        (step) => step.uses === "./.github/actions/setup",
      ),
    ).toBe(true);
    const webInstallerMacCacheSteps = webInstallerMacSteps.filter((step) =>
      String(step.uses ?? "").startsWith("actions/cache"),
    );
    expect(webInstallerMacCacheSteps).toEqual([]);

    // Every inherited actions/cache step (4 restore + 4 save = 8) and the
    // setup-node pnpm cache in ./.github/actions/setup/action.yml must skip
    // self-hosted runners so cold self-hosted macOS/Linux jobs never touch
    // GitHub Actions cache.
    const setupAction = readCompositeAction(".github/actions/setup/action.yml");
    const setupSteps = setupAction.runs?.steps ?? [];
    const setupCacheRestoreSteps = setupSteps.filter((step) =>
      String(step.uses ?? "").startsWith("actions/cache/restore@"),
    );
    const setupCacheSaveSteps = setupSteps.filter((step) =>
      String(step.uses ?? "").startsWith("actions/cache/save@"),
    );
    const allSetupCacheSteps = setupSteps.filter((step) =>
      String(step.uses ?? "").startsWith("actions/cache"),
    );
    expect(setupCacheRestoreSteps).toHaveLength(4);
    expect(setupCacheSaveSteps).toHaveLength(4);
    expect(allSetupCacheSteps).toHaveLength(8);
    for (const step of allSetupCacheSteps) {
      expect(
        String(step.if ?? ""),
        `.github/actions/setup/action.yml:${step.id ?? step.uses}`,
      ).toContain("runner.environment != 'self-hosted'");
    }
    expect(
      setupCacheRestoreSteps.map((step) => ({
        id: String(step.id ?? ""),
        if: String(step.if ?? ""),
      })),
    ).toEqual([
      {
        id: "node-toolcache",
        if: "inputs.node == 'true' && runner.environment != 'self-hosted' && steps.versions.outputs.node-toolcache-ready != 'true'",
      },
      {
        id: "go-toolcache",
        if: "inputs.go == 'true' && runner.environment != 'self-hosted' && steps.versions.outputs.go-toolcache-ready != 'true'",
      },
      {
        id: "node-modules",
        if: "inputs.install == 'true' && inputs.cache-node-modules == 'true' && runner.os != 'Windows' && runner.environment != 'self-hosted' && inputs.pnpm-filters == ''",
      },
      {
        id: "pnpm-verified",
        if: "inputs.install == 'true' && runner.environment != 'self-hosted'",
      },
    ]);
    expect(
      setupCacheSaveSteps.map((step) => ({
        key: String(step.with?.key ?? ""),
        if: String(step.if ?? ""),
      })),
    ).toEqual([
      {
        key: "${{ steps.node-toolcache.outputs.cache-primary-key }}",
        if: "github.event_name == 'push' && github.ref == 'refs/heads/main' && runner.environment != 'self-hosted' && inputs.node == 'true' && steps.versions.outputs.node-toolcache-ready != 'true' && steps.node-toolcache.outputs.cache-hit != 'true'",
      },
      {
        key: "${{ steps.go-toolcache.outputs.cache-primary-key }}",
        if: "github.event_name == 'push' && github.ref == 'refs/heads/main' && runner.environment != 'self-hosted' && inputs.go == 'true' && steps.versions.outputs.go-toolcache-ready != 'true' && steps.go-toolcache.outputs.cache-hit != 'true'",
      },
      {
        key: "${{ steps.node-modules.outputs.cache-primary-key }}",
        if: "inputs.install == 'true' && inputs.cache-node-modules == 'true' && runner.os != 'Windows' && runner.environment != 'self-hosted' && inputs.pnpm-filters == '' && inputs.save-node-modules == 'true' && steps.node-modules.outputs.cache-hit != 'true'",
      },
      {
        key: "${{ steps.pnpm-verified.outputs.cache-primary-key }}",
        if: "inputs.install == 'true' && runner.environment != 'self-hosted' && (inputs.save-node-modules == 'true' || inputs.save-pnpm-verified == 'true') && steps.pnpm-verified.outputs.cache-hit != 'true' && steps.pnpm-install.outputs.has-pnpm-verified == 'true'",
      },
    ]);
    const setupNodeStep = setupSteps.find((step) =>
      String(step.uses ?? "").startsWith("actions/setup-node@"),
    );
    expect(setupNodeStep?.with?.cache).toBe(
      "${{ inputs.install == 'true' && runner.environment != 'self-hosted' && (runner.os == 'Windows' || (github.event_name == 'push' && github.ref == 'refs/heads/main' && steps.node-modules.outputs.cache-hit != 'true')) && 'pnpm' || '' }}",
    );
    const setupGoStep = setupSteps.find((step) =>
      String(step.uses ?? "").startsWith("actions/setup-go@"),
    );
    expect(setupGoStep?.with?.cache).toBe(false);
  });

  it("preserves the top-level `verify` check name with fail-closed fast/heavy lanes and accurate Playwright ldd checks", () => {
    const wf = readWorkflow(".github/workflows/agent-verification.yml");
    const fastJob = wf.jobs?.["classify-and-quick"];
    const fullJob = wf.jobs?.["verify-full"];
    const aggregator = wf.jobs?.verify;

    expect(fastJob).toBeDefined();
    expect(fullJob).toBeDefined();
    expect(aggregator).toBeDefined();
    expect(wf.on?.pull_request?.types).toEqual(
      expect.arrayContaining(["ready_for_review", "converted_to_draft"]),
    );
    expect(String(fastJob?.if ?? "")).toContain("draft != true");
    expect(String(aggregator?.if ?? "")).toContain("draft != true");
    expect(aggregator?.name).toBeUndefined();
    expect(aggregator?.["runs-on"]).toBe("ubuntu-slim");
    expect(aggregator?.needs).toEqual(["classify-and-quick", "verify-full"]);
    expect(fullJob?.needs).toBe("classify-and-quick");
    expect(fullJob?.if).toBe(
      "(github.event_name != 'pull_request' || github.event.pull_request.draft != true) && needs.classify-and-quick.outputs.mode != 'skip' && needs.classify-and-quick.outputs.mode != 'quick'",
    );

    const fastSteps = fastJob?.steps ?? [];
    const classifyIndex = fastSteps.findIndex((step) => step.id === "classify");
    const setupIndex = fastSteps.findIndex(
      (step) => step.uses === "./.github/actions/setup",
    );
    const e2eInstallIndex = fastSteps.findIndex((step) =>
      String(step.run ?? "").includes("e2e-web install chromium"),
    );
    const quickIndex = fastSteps.findIndex((step) =>
      String(step.run ?? "").includes("pnpm verify:quick"),
    );
    const quickEvidenceIndex = fastSteps.findIndex((step) =>
      String(step.run ?? "").includes("accepted-cases.json"),
    );

    expect(classifyIndex).toBeGreaterThan(0);
    expect(classifyIndex).toBeLessThan(setupIndex);
    expect(setupIndex).toBeLessThan(e2eInstallIndex);
    expect(e2eInstallIndex).toBeLessThan(quickIndex);
    expect(quickIndex).toBeLessThan(quickEvidenceIndex);

    expect(fastSteps[setupIndex]?.if).toBe(
      "steps.classify.outputs.mode == 'quick'",
    );
    expect(fastSteps[e2eInstallIndex]?.if).toBe(
      "steps.classify.outputs.mode == 'quick'",
    );
    expect(fastSteps[quickIndex]?.if).toBe(
      "steps.classify.outputs.mode == 'quick'",
    );
    expect(fastSteps[quickEvidenceIndex]?.if).toBe(
      "always() && steps.classify.outputs.mode == 'quick'",
    );

    // P3-1: ldd glob covers modern chrome-headless-shell-linux64 layout and runs
    // after playwright install --only-shell chromium in verify-full.
    const e2eInstallRun = String(fastSteps[e2eInstallIndex]?.run ?? "");
    expect(e2eInstallRun).toContain("PLAYWRIGHT_BROWSERS_PATH");
    expect(e2eInstallRun).toContain("RUNNER_ENVIRONMENT");
    expect(e2eInstallRun).toContain("sudo -n true");
    expect(e2eInstallRun).toContain(
      "chromium_headless_shell-*/chrome-headless-shell-linux64/chrome-headless-shell",
    );

    const fullSteps = fullJob?.steps ?? [];
    const playwrightInstallStep = fullSteps.find((step) =>
      String(step.run ?? "").includes(
        "playwright install --only-shell chromium",
      ),
    );
    expect(playwrightInstallStep).toBeDefined();
    expect(String(playwrightInstallStep?.run ?? "")).toContain(
      "chromium_headless_shell-*/chrome-headless-shell-linux64/chrome-headless-shell",
    );
    expect(String(playwrightInstallStep?.run ?? "")).toContain('ldd "$bin"');
    expect(String(playwrightInstallStep?.run ?? "")).toContain("sudo -n true");

    // Aggregator fails closed if mode is empty/unexpected or verify-full fails.
    const aggRun = String(aggregator?.steps?.[0]?.run ?? "");
    expect(aggRun).toContain('if [ "$CLASSIFY_QUICK_RESULT" != success ]');
    expect(aggRun).toContain('if [ "$VERIFY_FULL_RESULT" != success ]');

    // Both jobs keep pinned pull_request.base.sha as fallback BASE (never
    // moving origin/<base_ref>, which can distort merge-base on pinned reruns)
    // and pass PR_HEAD_SHA so the scripts bind verified synthetic PR merges to
    // HEAD^1 before any merge-base calculation.
    for (const [label, job] of [
      ["classify-and-quick", fastJob],
      ["verify-full", fullJob],
    ] as const) {
      const baseExpr = String(job?.env?.BASE ?? "");
      expect(baseExpr, label).toContain("github.event.pull_request.base.sha");
      expect(baseExpr, label).not.toContain(
        "format('origin/{0}', github.base_ref)",
      );
      expect(String(job?.env?.PR_HEAD_SHA ?? ""), label).toContain(
        "github.event.pull_request.head.sha",
      );
    }
    expect(String(fastSteps[classifyIndex]?.run ?? "")).toContain(
      '--pr-head "$PR_HEAD_SHA"',
    );
  });

  it("keeps evolution-ratchet.yml pull_request unfiltered with draft guard so live-repo ratchets cover all ready PRs", () => {
    const wf = readWorkflow(".github/workflows/evolution-ratchet.yml");
    expect(wf.on?.schedule).toBeDefined();
    expect(wf.on?.workflow_dispatch).toBeDefined();
    expect(wf.on?.merge_group).toBeDefined();
    expect(wf.on?.pull_request).toBeDefined();
    expect(wf.on?.pull_request?.paths).toBeUndefined();
    expect(wf.on?.pull_request?.types).toEqual(
      expect.arrayContaining(["ready_for_review", "converted_to_draft"]),
    );
    expect(String(wf.jobs?.["evolution-tests"]?.if ?? "")).toContain(
      "draft != true",
    );
  });

  it("respects runner-provided NODE_OPTIONS heap limits in workflows and run-with-env.mjs", () => {
    const ci = readWorkflow(".github/workflows/ci.yml");
    const agentVerify = readWorkflow(
      ".github/workflows/agent-verification.yml",
    );

    // Neither workflow hard-overrides job-level NODE_OPTIONS.
    expect(ci.jobs?.["web-lint"]?.env?.NODE_OPTIONS).toBeUndefined();
    expect(
      ci.jobs?.["web-typecheck-doctor"]?.env?.NODE_OPTIONS,
    ).toBeUndefined();
    expect(
      agentVerify.jobs?.["classify-and-quick"]?.env?.NODE_OPTIONS,
    ).toBeUndefined();
    expect(
      agentVerify.jobs?.["verify-full"]?.env?.NODE_OPTIONS,
    ).toBeUndefined();

    // run-with-env.mjs preserves a pre-set --max-old-space-size or V8
    // underscore --max_old_space_size cap and applies the default when unset.
    for (const existingCap of [
      "--max-old-space-size=2560",
      "--max_old_space_size=2560",
    ]) {
      const preserved = spawnSync(
        process.execPath,
        [
          runWithEnvCli,
          "NODE_OPTIONS=--max-old-space-size=6144",
          "--",
          process.execPath,
          "-p",
          "process.env.NODE_OPTIONS",
        ],
        {
          encoding: "utf8",
          env: { ...process.env, NODE_OPTIONS: existingCap },
        },
      );
      expect(preserved.status, preserved.stderr).toBe(0);
      expect(preserved.stdout.trim()).toBe(existingCap);
    }

    // Workflows also match both hyphen and underscore V8 flag spellings.
    for (const relPath of [
      ".github/workflows/ci.yml",
      ".github/workflows/agent-verification.yml",
    ]) {
      expect(
        readFileSync(path.join(repoRoot, relPath), "utf8"),
        relPath,
      ).toContain("*--max[-_]old[-_]space[-_]size*");
    }

    const defaulted = spawnSync(
      process.execPath,
      [
        runWithEnvCli,
        "NODE_OPTIONS=--max-old-space-size=6144",
        "--",
        process.execPath,
        "-p",
        "process.env.NODE_OPTIONS",
      ],
      {
        encoding: "utf8",
        env: { ...process.env, NODE_OPTIONS: "" },
      },
    );
    expect(defaulted.status, defaulted.stderr).toBe(0);
    expect(defaulted.stdout.trim()).toBe("--max-old-space-size=6144");
  });

  it("avoids shared /tmp collisions, locks sdkmanager on host-shared $HOME/.cache, and documents public-repo security controls", () => {
    const mobileRaw = readFileSync(
      path.join(repoRoot, ".github/workflows/mobile-ci.yml"),
      "utf8",
    );
    expect(mobileRaw).not.toContain("/tmp/linger-gradle-mirror.gradle");
    expect(mobileRaw).toContain("$RUNNER_TEMP/linger-gradle-mirror.gradle");
    expect(mobileRaw).toContain("GRADLE_USER_HOME=");
    expect(mobileRaw).toContain("$HOME/.cache/linger-android-sdkmanager.lock");
    expect(mobileRaw).not.toContain(
      "${XDG_CACHE_HOME:-$HOME/.cache}/linger-android-sdkmanager.lock",
    );

    const doc = readFileSync(
      path.join(repoRoot, "docs/agent-verification.md"),
      "utf8",
    );
    expect(doc).toContain("approval_policy = all_external_contributors");
    for (const runnerVar of LINUX_RUNNER_VARS) {
      expect(doc, `docs/agent-verification.md missing ${runnerVar}`).toContain(
        runnerVar,
      );
    }
    for (const hostPrereq of [
      "python3",
      "fs.inotify.max_user_watches",
      "GIT_CONFIG_GLOBAL",
      "COREPACK_ENABLE_DOWNLOAD_PROMPT=0",
    ]) {
      expect(doc, `docs/agent-verification.md missing ${hostPrereq}`).toContain(
        hostPrereq,
      );
    }
  });

  it("skips all heavy app checks in scripts/check-plan.mjs for docs, markdown, NOTICE, and changelog-only PRs", () => {
    const workspace = readWorkspace(repoRoot);
    for (const file of [
      "docs/index.md",
      "docs/changelog/releases.json",
      "README.md",
      "NOTICE",
      "LICENSE",
      "apps/homepage/src/pages/index.astro",
      "evolution/policy.json",
      "mobile/internal/client/client.go",
    ]) {
      const plan = planChecks([file], workspace);
      const selectedCiKeys = formatPlan(plan, "github")
        .split("\n")
        .filter((line) => line.endsWith("=true"))
        .map((line) => line.split("=")[0]);
      expect(selectedCiKeys, `${file} should skip all heavy app jobs`).toEqual(
        [],
      );
    }

    // Real Web runtime edits must still trigger check (web).
    const webPlan = planChecks(
      ["apps/web/src/features/rooms/chat/composer.tsx"],
      workspace,
    );
    const webCiKeys = Object.fromEntries(
      formatPlan(webPlan, "github")
        .split("\n")
        .map((line) => line.split("=")),
    );
    expect(webCiKeys.web).toBe("true");
  });
});
