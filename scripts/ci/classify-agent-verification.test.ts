import { execFileSync, spawnSync } from "node:child_process";
import {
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
  parseFileListInput,
} from "./classify-agent-verification.mjs";

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const classifierCli = path.join(
  repoRoot,
  "scripts/ci/classify-agent-verification.mjs",
);

const SAME_REPO_GUARD =
  "github.event.pull_request.head.repo.full_name == github.repository";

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
  if?: string;
  "runs-on"?: unknown;
  services?: Record<string, WorkflowService>;
  steps?: WorkflowStep[];
  uses?: string;
}

interface WorkflowDoc {
  name?: string;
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

function readWorkflow(relPath: string): WorkflowDoc {
  return parse(
    readFileSync(path.join(repoRoot, relPath), "utf8"),
  ) as WorkflowDoc;
}

// Evaluates the exact subset of GitHub Actions expression syntax used in
// `runs-on` routing lines so tests prove external fork PRs cannot route to
// self-hosted runners under any trigger combination.
function evaluateRunsOnExpression(
  runsOn: string,
  context: {
    eventName: string;
    headRepoFullName: string;
    repository: string;
    ciLinuxRunner: string;
    ciDockerLinuxRunner: string;
  },
): string {
  const match = /^\$\{\{\s*([\s\S]+?)\s*\}\}$/.exec(runsOn.trim());
  if (!match) return runsOn;
  let expr = match[1];
  const replacements: Array<[string, string]> = [
    ["github.event_name", JSON.stringify(context.eventName)],
    [
      "github.event.pull_request.head.repo.full_name",
      JSON.stringify(context.headRepoFullName),
    ],
    ["github.repository", JSON.stringify(context.repository)],
    [
      "vars.CI_DOCKER_LINUX_RUNNER",
      JSON.stringify(context.ciDockerLinuxRunner),
    ],
    ["vars.CI_LINUX_RUNNER", JSON.stringify(context.ciLinuxRunner)],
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
  it("routes docs-only, legal, homepage, mobile, evolution, i18n, and Atlas metadata PRs to skip", () => {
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
          "apps/web/src/i18n/locales/en/common.json",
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
        name: "web-i18n-only",
        files: [
          "apps/web/src/i18n/locales/zh-CN/common.json",
          "apps/web/src/i18n/index.ts",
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
});

describe("public-repo self-hosted runner security & workflow fast-track invariants", () => {
  const workflowFiles = readdirSync(path.join(repoRoot, ".github/workflows"))
    .filter((name) => name.endsWith(".yml") || name.endsWith(".yaml"))
    .sort();

  it("enforces same-repo PR guard on every runs-on referencing CI_LINUX_RUNNER or CI_DOCKER_LINUX_RUNNER", () => {
    let checkedRunnerJobs = 0;

    for (const file of workflowFiles) {
      const relPath = `.github/workflows/${file}`;
      const rawText = readFileSync(path.join(repoRoot, relPath), "utf8");
      for (const [index, line] of rawText.split("\n").entries()) {
        if (
          /^\s*runs-on:/.test(line) &&
          (line.includes("CI_LINUX_RUNNER") ||
            line.includes("CI_DOCKER_LINUX_RUNNER"))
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
        if (
          !runsOn.includes("CI_LINUX_RUNNER") &&
          !runsOn.includes("CI_DOCKER_LINUX_RUNNER")
        ) {
          continue;
        }
        checkedRunnerJobs += 1;
        expect(runsOn, `${relPath}:${jobId}`).toContain(SAME_REPO_GUARD);

        const expectedFallback = runsOn.includes("'ubuntu-24.04'")
          ? "ubuntu-24.04"
          : "ubuntu-latest";
        const expectedSelfHosted = runsOn.includes("CI_DOCKER_LINUX_RUNNER")
          ? "self-hosted-185-docker"
          : "self-hosted-185";

        // External fork pull_request MUST ALWAYS fall back to GitHub-hosted.
        expect(
          evaluateRunsOnExpression(runsOn, {
            eventName: "pull_request",
            headRepoFullName: "external-contributor/linger",
            repository: "oldwinter/linger",
            ciLinuxRunner: "self-hosted-185",
            ciDockerLinuxRunner: "self-hosted-185-docker",
          }),
          `${relPath}:${jobId} external fork pull_request`,
        ).toBe(expectedFallback);

        // External fork pull_request_target MUST ALWAYS fall back to GitHub-hosted.
        expect(
          evaluateRunsOnExpression(runsOn, {
            eventName: "pull_request_target",
            headRepoFullName: "external-contributor/linger",
            repository: "oldwinter/linger",
            ciLinuxRunner: "self-hosted-185",
            ciDockerLinuxRunner: "self-hosted-185-docker",
          }),
          `${relPath}:${jobId} external fork pull_request_target`,
        ).toBe(expectedFallback);

        // Deleted fork (empty head repo) MUST ALWAYS fall back to GitHub-hosted.
        expect(
          evaluateRunsOnExpression(runsOn, {
            eventName: "pull_request",
            headRepoFullName: "",
            repository: "oldwinter/linger",
            ciLinuxRunner: "self-hosted-185",
            ciDockerLinuxRunner: "self-hosted-185-docker",
          }),
          `${relPath}:${jobId} deleted fork pull_request`,
        ).toBe(expectedFallback);

        // Same-repo PR routes to self-hosted when variable is set.
        expect(
          evaluateRunsOnExpression(runsOn, {
            eventName: "pull_request",
            headRepoFullName: "oldwinter/linger",
            repository: "oldwinter/linger",
            ciLinuxRunner: "self-hosted-185",
            ciDockerLinuxRunner: "self-hosted-185-docker",
          }),
          `${relPath}:${jobId} same-repo pull_request`,
        ).toBe(expectedSelfHosted);

        // Same-repo PR with empty variable falls back identically to original runner.
        expect(
          evaluateRunsOnExpression(runsOn, {
            eventName: "pull_request",
            headRepoFullName: "oldwinter/linger",
            repository: "oldwinter/linger",
            ciLinuxRunner: "",
            ciDockerLinuxRunner: "",
          }),
          `${relPath}:${jobId} empty variable fallback`,
        ).toBe(expectedFallback);

        // Trusted mainline events route to self-hosted when variable is set.
        for (const trustedEvent of [
          "push",
          "workflow_dispatch",
          "merge_group",
        ]) {
          expect(
            evaluateRunsOnExpression(runsOn, {
              eventName: trustedEvent,
              headRepoFullName: "",
              repository: "oldwinter/linger",
              ciLinuxRunner: "self-hosted-185",
              ciDockerLinuxRunner: "self-hosted-185-docker",
            }),
            `${relPath}:${jobId} ${trustedEvent}`,
          ).toBe(expectedSelfHosted);
        }
      }
    }

    // 1 (agent-verification) + 2 (evolution-ratchet) + 1 (agent-contract-review)
    // + 1 (p0-agent-runtime-gate) + 25 (ci.yml) + 6 (mobile-ci.yml) = 36 jobs.
    expect(checkedRunnerJobs).toBe(36);
  });

  it("routes agent-contract-review.yml same-repo pull_request_target to CI_LINUX_RUNNER while blocking forks", () => {
    const wf = readWorkflow(".github/workflows/agent-contract-review.yml");
    const runsOn = String(wf.jobs?.review?.["runs-on"] ?? "");
    expect(
      evaluateRunsOnExpression(runsOn, {
        eventName: "pull_request_target",
        headRepoFullName: "oldwinter/linger",
        repository: "oldwinter/linger",
        ciLinuxRunner: "self-hosted-185",
        ciDockerLinuxRunner: "self-hosted-185-docker",
      }),
    ).toBe("self-hosted-185");
    expect(
      evaluateRunsOnExpression(runsOn, {
        eventName: "pull_request_target",
        headRepoFullName: "fork-owner/linger",
        repository: "oldwinter/linger",
        ciLinuxRunner: "self-hosted-185",
        ciDockerLinuxRunner: "self-hosted-185-docker",
      }),
    ).toBe("ubuntu-latest");
  });

  it("routes Docker-service Linux jobs to CI_DOCKER_LINUX_RUNNER with dynamic port binding and leaves Windows/macOS untouched", () => {
    const ci = readWorkflow(".github/workflows/ci.yml");
    const p0 = readWorkflow(".github/workflows/p0-agent-runtime-gate.yml");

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

    expect(ci.jobs?.computer_go_windows?.["runs-on"]).toBe("windows-latest");
    expect(ci.jobs?.teamhub_cli_windows?.["runs-on"]).toBe("windows-latest");
    expect(p0.jobs?.["p0-agent-runtime-macos"]?.["runs-on"]).toBe(
      "macos-26-intel",
    );
  });

  it("keeps agent-verification.yml check name `verify` with fail-closed fast-track gates and self-hosted browser reuse", () => {
    const wf = readWorkflow(".github/workflows/agent-verification.yml");
    const verify = wf.jobs?.verify;
    expect(verify).toBeDefined();
    expect(verify?.name).toBeUndefined();

    const steps = verify?.steps ?? [];
    const classifyIndex = steps.findIndex((step) => step.id === "classify");
    const setupIndex = steps.findIndex(
      (step) => step.uses === "./.github/actions/setup",
    );
    const e2eInstallIndex = steps.findIndex((step) =>
      String(step.run ?? "").includes("e2e-web install chromium"),
    );
    const quickIndex = steps.findIndex((step) =>
      String(step.run ?? "").includes("pnpm verify:quick"),
    );
    const fullIndex = steps.findIndex((step) =>
      String(step.run ?? "").includes("pnpm verify:full"),
    );
    const evidenceIndex = steps.findIndex((step) =>
      String(step.run ?? "").includes("accepted-cases.json"),
    );

    expect(classifyIndex).toBeGreaterThan(0);
    expect(classifyIndex).toBeLessThan(setupIndex);
    expect(setupIndex).toBeLessThan(e2eInstallIndex);
    expect(e2eInstallIndex).toBeLessThan(quickIndex);
    expect(quickIndex).toBeLessThan(fullIndex);
    expect(fullIndex).toBeLessThan(evidenceIndex);

    // Fail-closed step conditions: empty or unrecognized mode runs quick + full.
    expect(steps[setupIndex]?.if).toBe("steps.classify.outputs.mode != 'skip'");
    expect(steps[quickIndex]?.if).toBe("steps.classify.outputs.mode != 'skip'");
    expect(steps[fullIndex]?.if).toBe(
      "steps.classify.outputs.mode != 'skip' && steps.classify.outputs.mode != 'quick'",
    );
    expect(steps[evidenceIndex]?.if).toBe(
      "always() && steps.classify.outputs.mode != 'skip'",
    );

    // Self-hosted browser install avoids unconditional sudo --with-deps.
    const e2eInstallRun = String(steps[e2eInstallIndex]?.run ?? "");
    expect(e2eInstallRun).toContain("PLAYWRIGHT_BROWSERS_PATH");
    expect(e2eInstallRun).toContain("RUNNER_ENVIRONMENT");
    expect(e2eInstallRun).toContain("sudo -n true");
  });

  it("scopes evolution-ratchet.yml pull_request triggers while preserving schedule and workflow_dispatch", () => {
    const wf = readWorkflow(".github/workflows/evolution-ratchet.yml");
    expect(wf.on?.schedule).toBeDefined();
    expect(wf.on?.workflow_dispatch).toBeDefined();
    expect(wf.on?.merge_group).toBeDefined();
    expect(wf.on?.pull_request?.paths).toEqual([
      "evolution/**",
      "scripts/ci/**",
      ".github/workflows/evolution-ratchet.yml",
    ]);
  });

  it("avoids shared /tmp collisions and isolates Gradle per slot in mobile-ci.yml", () => {
    const mobileRaw = readFileSync(
      path.join(repoRoot, ".github/workflows/mobile-ci.yml"),
      "utf8",
    );
    expect(mobileRaw).not.toContain("/tmp/linger-gradle-mirror.gradle");
    expect(mobileRaw).toContain("$RUNNER_TEMP/linger-gradle-mirror.gradle");
    expect(mobileRaw).toContain("GRADLE_USER_HOME=");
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
