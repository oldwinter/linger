import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";

const repositoryRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);

const readRepositoryFile = (relativePath: string) =>
  readFile(path.join(repositoryRoot, relativePath), "utf8");

interface WorkflowJob {
  name?: string;
  needs?: string | string[];
  if?: string;
  "runs-on"?: string;
  strategy?: {
    "fail-fast"?: boolean;
    matrix?: {
      shard?: number[];
      include?: Array<{ group: string; projects: string }>;
    };
  };
  steps?: Array<{
    name?: string;
    uses?: string;
    with?: Record<string, unknown>;
    env?: Record<string, string>;
    run?: string;
  }>;
}

interface WorkflowDocument {
  jobs: Record<string, WorkflowJob>;
}

describe("CI node-services split and build/test hygiene invariants", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("splits check (node-services) into static, project-grouped test jobs, and postgres with a check aggregator (CI-06)", async () => {
    const ci = parse(
      await readRepositoryFile(".github/workflows/ci.yml"),
    ) as WorkflowDocument;

    const staticJob = ci.jobs.node_services_static;
    expect(staticJob).toBeDefined();
    expect(staticJob?.needs).toBe("changes");
    expect(staticJob?.if).toContain("needs.changes.outputs['node-services']");
    expect(staticJob?.["runs-on"]).toContain("vars.CI_LINUX_RUNNER");
    expect(staticJob?.["runs-on"]).toContain("'ubuntu-latest'");
    expect(staticJob?.["runs-on"]).toContain(
      "github.event.pull_request.head.repo.full_name == github.repository",
    );
    const staticRun = (staticJob?.steps ?? [])
      .map((step) => step.run ?? "")
      .join("\n");
    expect(staticRun).toContain("make check-node-services-static");

    const testsJob = ci.jobs.node_services_tests;
    expect(testsJob).toBeDefined();
    expect(testsJob?.needs).toBe("changes");
    expect(testsJob?.if).toContain("needs.changes.outputs['node-services']");
    expect(testsJob?.["runs-on"]).toContain("vars.CI_LINUX_RUNNER");
    expect(testsJob?.["runs-on"]).toContain("'ubuntu-latest'");
    expect(testsJob?.["runs-on"]).toContain(
      "github.event.pull_request.head.repo.full_name == github.repository",
    );
    expect(testsJob?.strategy?.["fail-fast"]).toBe(false);
    expect(testsJob?.strategy?.matrix?.include).toEqual([
      { group: "roles", projects: "roles" },
      { group: "agent", projects: "agent agent-process" },
      { group: "document", projects: "document" },
    ]);
    const testsRun = (testsJob?.steps ?? [])
      .map((step) => step.run ?? "")
      .join("\n");
    expect(testsRun).toContain(
      'make check-node-services-tests PROJECTS="${{ matrix.projects }}"',
    );

    const postgresJob = ci.jobs.node_services_postgres;
    expect(postgresJob).toBeDefined();
    expect(postgresJob?.needs).toBe("changes");
    expect(postgresJob?.if).toContain("needs.changes.outputs['node-services']");
    expect(postgresJob?.if).toContain(
      "needs.changes.outputs['teamhub-migrations']",
    );
    const postgresRun = (postgresJob?.steps ?? [])
      .map((step) => step.run ?? "")
      .join("\n");
    expect(postgresRun).toContain("make check-node-services-postgres");

    const aggregator = ci.jobs.node_services;
    expect(aggregator).toBeDefined();
    expect(aggregator?.name).toBe("check (node-services)");
    expect(aggregator?.needs).toEqual([
      "changes",
      "node_services_static",
      "node_services_tests",
      "node_services_postgres",
    ]);
    expect(aggregator?.["runs-on"]).toBe("ubuntu-slim");
    expect(aggregator?.if).toContain("!cancelled()");
    expect(aggregator?.if).toContain("draft != true");
    const gateStep = aggregator?.steps?.[0];
    expect(gateStep?.env).toMatchObject({
      CHANGES_RESULT: "${{ needs.changes.result }}",
      NODE_SERVICES_CHANGED: "${{ needs.changes.outputs['node-services'] }}",
      TEAMHUB_MIGRATIONS_CHANGED:
        "${{ needs.changes.outputs['teamhub-migrations'] }}",
      NODE_SERVICES_STATIC_RESULT: "${{ needs.node_services_static.result }}",
      NODE_SERVICES_TESTS_RESULT: "${{ needs.node_services_tests.result }}",
      NODE_SERVICES_POSTGRES_RESULT:
        "${{ needs.node_services_postgres.result }}",
    });
    expect(gateStep?.run).toContain('if [ "$CHANGES_RESULT" != success ]');
    expect(gateStep?.run).toContain("node_services_static");
    expect(gateStep?.run).toContain("node_services_tests");
    expect(gateStep?.run).toContain("node_services_postgres");

    const makefile = await readRepositoryFile("Makefile");
    expect(makefile).toContain("check-node-services-static:");
    expect(makefile).toContain("check-node-services-tests:");
    expect(makefile).toContain("check-node-services-postgres:");
    expect(makefile).toContain(
      "$(foreach project,$(PROJECTS), --project $(project))",
    );
  });

  it("raises node-services Vitest maxWorkers to 3 on CI while keeping stateful and mocked suites isolated (CI-06)", async () => {
    const configUrl = pathToFileURL(
      path.join(repositoryRoot, "apps/node-services/vitest.config.ts"),
    ).href;

    vi.stubEnv("CI", "true");
    const ciConfig = (await import(`${configUrl}?ci=true`)).default as {
      test: {
        maxWorkers: number;
        unstubEnvs?: boolean;
        unstubGlobals?: boolean;
        projects: Array<{
          test: {
            name: string;
            isolate?: boolean;
            include?: string[];
            exclude?: string[];
            fileParallelism?: boolean;
            sequence?: { groupOrder?: number };
          };
        }>;
      };
    };
    expect(ciConfig.test.maxWorkers).toBe(3);
    expect(ciConfig.test.unstubEnvs).toBe(true);
    expect(ciConfig.test.unstubGlobals).toBe(true);

    vi.stubEnv("CI", "");
    const localConfig = (await import(`${configUrl}?ci=false`))
      .default as typeof ciConfig;
    expect(localConfig.test.maxWorkers).toBe(2);

    const byName = Object.fromEntries(
      ciConfig.test.projects.map((project) => [
        project.test.name,
        project.test,
      ]),
    );
    expect(byName.document?.fileParallelism).toBe(true);
    expect(byName.document?.sequence?.groupOrder).toBe(1);
    expect(byName["document-isolated"]?.isolate).toBe(true);
    expect(byName["roles-isolated"]?.isolate).toBe(true);
    expect(byName["roles-isolated"]?.include).toContain("tests/main.test.ts");
    expect(byName.roles?.exclude).toContain("tests/main.test.ts");
    expect(byName["agent-isolated"]?.isolate).toBe(true);
    expect(byName["agent-isolated"]?.include).toContain(
      "tests/agent/observability/agent-log.test.ts",
    );
    expect(byName["agent-process"]?.isolate).toBe(true);
    expect(byName["agent-process"]?.fileParallelism).toBe(false);
    expect(byName["agent-process"]?.sequence?.groupOrder).toBe(3);
  });

  it("unifies CGO_ENABLED=0 -trimpath flags and cleans daemon build temp dirs on failure (CI-08)", async () => {
    const daemonTest = await readRepositoryFile(
      "apps/node-services/tests/agent/runner-gateway/go-local-daemon-process.test.ts",
    );
    expect(daemonTest).toContain('["build", "-trimpath", "-o", daemon');
    expect(daemonTest).toContain('CGO_ENABLED: "0"');
    expect(daemonTest).toContain("buildRoot = root;");
    expect(daemonTest).toContain("Promise.allSettled([");
    expect(daemonTest).toMatch(
      /afterAll\(async \(\) => \{[\s\S]*if \(buildRoot\)[\s\S]*rm\(root, \{ recursive: true, force: true \}\)/,
    );

    for (const script of [
      "scripts/smoke-local-runner.sh",
      "scripts/smoke-local-runner-live.sh",
      "apps/teamhub/scripts/smoke-agent-compose.sh",
    ]) {
      const content = await readRepositoryFile(script);
      const goBuildLines = content
        .split("\n")
        .filter((line) => line.includes("go build "));
      expect(goBuildLines.length, script).toBeGreaterThanOrEqual(2);
      for (const line of goBuildLines) {
        expect(line, `${script}: ${line}`).toContain("CGO_ENABLED=0");
        expect(line, `${script}: ${line}`).toContain("-trimpath");
      }
    }

    const rootMakefile = await readRepositoryFile("Makefile");
    expect(rootMakefile).toContain(
      "cd apps/computer/local-daemon && CGO_ENABLED=0 go test -trimpath ./... -run '^$$'",
    );
    expect(rootMakefile).toContain(
      "cd contracts/generated/go && CGO_ENABLED=0 go test -trimpath ./...",
    );
    expect(rootMakefile).toContain("prune-go-cache:");

    const airConfig = await readRepositoryFile("apps/teamhub/.air.toml");
    expect(airConfig).toContain("go build -trimpath -o ./.local/air/teamhub");
    expect(airConfig).toContain(
      "go build -trimpath -o ./.local/air/teamhub.exe",
    );

    const mobileMakefile = await readRepositoryFile("mobile/Makefile");
    expect(mobileMakefile).toContain(
      "CGO_ENABLED=1 go test -race -count=1 ./...",
    );
    expect(mobileMakefile).toContain("./scripts/check-hybrid-v2.sh");
    expect(mobileMakefile).toContain("CGO_ENABLED=0 go vet -trimpath ./...");

    const relayMakefile = await readRepositoryFile("apps/relay/Makefile");
    expect(relayMakefile).toContain(
      "CGO_ENABLED=1 go test -trimpath -race -count=1 ./...",
    );
  });

  it("cleans temporary directories in the TS test suites audited in CI-08", async () => {
    const cleanedAfterEachFiles = [
      "apps/teamhub-cli/src/document-image-commands.test.ts",
      "apps/node-services/tests/model-call-log.test.ts",
      "apps/desktop/src/main/legacy-bridge.test.ts",
      "apps/desktop/src/main/legacy-migration.test.ts",
      "apps/desktop/src/main/computer-credential.test.ts",
      "apps/linger-installer/src/main.test.ts",
      "scripts/prepare-source-dependencies.test.ts",
      "packages/local-installation/src/user-environment.test.ts",
    ];
    for (const file of cleanedAfterEachFiles) {
      const content = await readRepositoryFile(file);
      expect(content, `${file} missing afterEach`).toContain("afterEach");
      expect(content, `${file} missing rm/rmSync cleanup`).toMatch(
        /\brm(?:Sync)?\([^)]*recursive:\s*true/,
      );
    }

    const liveAudio = await readRepositoryFile(
      "apps/voice-runtime/acceptance/live-audio/live-audio.test.ts",
    );
    expect(liveAudio).not.toMatch(/^const ttsDir = mkdtempSync/m);
    expect(liveAudio).toMatch(/afterAll\(\(\) => \{[\s\S]*rmSync\(ttsDir/);
  });
});
