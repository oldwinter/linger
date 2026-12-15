import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";
import { parse } from "yaml";

import { parseArgs as parseCoverageArgs } from "./coverage-threshold.mjs";

const repositoryRoot = process.cwd();

interface WorkflowStep {
  id?: string;
  name?: string;
  uses?: string;
  if?: string;
  run?: string;
  "working-directory"?: string;
  with?: Record<string, unknown>;
}

interface WorkflowJob {
  name?: string;
  needs?: string | string[];
  outputs?: Record<string, string>;
  steps?: WorkflowStep[];
}

interface ParsedWorkflow {
  jobs: Record<string, WorkflowJob>;
}

interface ParsedAction {
  runs: {
    steps: WorkflowStep[];
  };
}

function readText(relativePath: string): string {
  return readFileSync(path.join(repositoryRoot, relativePath), "utf8");
}

function readYaml<T>(relativePath: string): T {
  return parse(readText(relativePath)) as T;
}

describe("CI quality gates for Go -race, lint, gofmt, voice-runtime, computer TS, and web bundle budgets", () => {
  const ci = readYaml<ParsedWorkflow>(".github/workflows/ci.yml");
  const mobileCi = readYaml<ParsedWorkflow>(".github/workflows/mobile-ci.yml");
  const checkAction = readYaml<ParsedAction>(
    ".github/actions/check/action.yml",
  );
  const rootMakefile = readText("Makefile");
  const teamhubMakefile = readText("apps/teamhub/Makefile");
  const mobileMakefile = readText("mobile/Makefile");

  it("enables -race in TeamHub unit tests invoked by check (teamhub)", () => {
    const testTarget = teamhubMakefile.slice(
      teamhubMakefile.indexOf("\ntest:\n"),
      teamhubMakefile.indexOf("\ntest-race:\n"),
    );
    expect(testTarget).toContain(
      "CGO_ENABLED=1 TEST_DATABASE_URL= go test -race -trimpath ",
    );
    expect(testTarget).toContain(
      "cd ../../skills && CGO_ENABLED=1 go test -race -trimpath ./...",
    );
    expect(testTarget).toContain(
      "cd ../../packages/secguard-go && CGO_ENABLED=1 go test -race -trimpath ./...",
    );
  });

  it("enforces gofmt, golangci-lint, and core package -race in check-computer-go and computer_go CI", () => {
    const targetSection = rootMakefile.slice(
      rootMakefile.indexOf("COMPUTER_GO_RACE_PACKAGES :="),
      rootMakefile.indexOf("\ncheck-computer-release:\n"),
    );
    expect(targetSection).toContain("gofmt -l cmd internal");
    expect(targetSection).toContain("$(MAKE) -C apps/teamhub lint-go-daemon");
    expect(targetSection).toContain(
      "CGO_ENABLED=1 $(COMPUTER_TEST_RUNNER) go test -race -trimpath $(COMPUTER_GO_RACE_PACKAGES)",
    );
    expect(targetSection).toContain(
      "CGO_ENABLED=1 $(COMPUTER_TEST_RUNNER) go test -race -trimpath ./internal/localmodels -run '$(COMPUTER_GO_LOCALMODELS_RACE_RUN)'",
    );
    for (const pkg of [
      "./internal/daemon",
      "./cmd/linger-computer-daemon",
      "./internal/linger/transport",
      "./internal/linger/context",
      "./internal/computerconfig",
      "./internal/localmodels",
    ]) {
      expect(targetSection).toContain(pkg);
    }

    const computerGoJob = ci.jobs.computer_go;
    expect(computerGoJob).toBeDefined();
    const checkout = (computerGoJob?.steps ?? []).find((step) =>
      String(step.uses ?? "").startsWith("actions/checkout@"),
    );
    expect(checkout?.with?.["fetch-depth"]).toBe(0);

    const computerGoRuns = (computerGoJob?.steps ?? [])
      .map((step) => step.run ?? "")
      .join("\n");
    expect(computerGoRuns).toContain("pnpm --filter @linger/computer check");

    const restoreToolsStep = checkAction.runs.steps.find(
      (step) =>
        String(step.uses ?? "").startsWith("actions/cache/restore@") &&
        String(step.with?.path ?? "") === "apps/teamhub/.tools/bin" &&
        String(step.if ?? "").includes("computer-go"),
    );
    expect(restoreToolsStep).toBeDefined();

    const pruneRun = (ci.jobs["prune-caches"]?.steps ?? [])
      .map((step) => step.run ?? "")
      .join("\n");
    expect(pruneRun).toContain("--keep-latest golangci-lint-daemon-Linux-");
  });

  it("enforces gofmt in mobile/Makefile and Mobile Companion CI", () => {
    expect(mobileMakefile).toContain("fmt-check:");
    expect(mobileMakefile).toContain("gofmt -l cmd internal");
    expect(mobileMakefile).toMatch(/^check:.*fmt-check/m);

    const mobileSteps = mobileCi.jobs["mobile-go-test"]?.steps ?? [];
    const fmtStep = mobileSteps.find(
      (step) =>
        step["working-directory"] === "mobile" &&
        String(step.run ?? "").includes("make fmt-check"),
    );
    expect(fmtStep).toBeDefined();
  });

  it("runs the full mobile race suite once inside the Hybrid v2 checks", () => {
    const runs = (mobileCi.jobs["mobile-go-test"]?.steps ?? [])
      .map((step) => step.run ?? "")
      .join("\n");
    expect(
      runs.match(/bash mobile\/scripts\/check-hybrid-v2.sh --all-go/g),
    ).toHaveLength(1);
    expect(runs).not.toContain("go test -race");
    const hybrid = readText("mobile/scripts/check-hybrid-v2.sh");
    expect(hybrid).toContain(
      "go vet ./corebridge/... ./cmd/liblingercore/... ./internal/qrscan/...",
    );
    expect(hybrid).toContain("go test -race -p 2 -count=1 ./...");
    expect(hybrid).toContain("go test -race -count=1");
    expect(hybrid).toContain("CGO_ENABLED=1 go build -buildmode=c-shared");
  });

  it("wires check (voice-runtime) in CI and check action", () => {
    expect(ci.jobs.changes?.outputs?.["voice-runtime"]).toBe(
      "${{ steps.filter.outputs['voice-runtime'] }}",
    );
    const voiceJob = ci.jobs.voice_runtime;
    expect(voiceJob?.name).toBe("check (voice-runtime)");
    const checkStep = (voiceJob?.steps ?? []).find(
      (step) => step.uses === "./.github/actions/check",
    );
    expect(checkStep?.with?.app).toBe("voice-runtime");

    const planRun =
      checkAction.runs.steps.find((step) => step.id === "plan")?.run ?? "";
    expect(planRun).toContain("voice-runtime");
  });

  it("enforces make check-web-build in web-static CI job", () => {
    const webStaticRuns = (ci.jobs["web-static"]?.steps ?? [])
      .map((step) => step.run ?? "")
      .join("\n");
    expect(webStaticRuns).toContain("make check-web-build");
  });

  it("wires check-companion-cloud in Makefile and CI for clean-room compliance and -race tests", () => {
    expect(rootMakefile).toContain("check-companion-cloud:");
    expect(rootMakefile).toContain(
      "CGO_ENABLED=1 $(MAKE) -C services/companion-cloud check",
    );

    const companionMakefile = readText("services/companion-cloud/Makefile");
    expect(companionMakefile).toContain("go test -race -count=1 ./...");

    expect(ci.jobs.changes?.outputs?.["companion-cloud"]).toBe(
      "${{ steps.filter.outputs['companion-cloud'] }}",
    );
    const companionJob = ci.jobs.companion_cloud;
    expect(companionJob?.name).toBe("check (companion-cloud)");
    const companionRuns = (companionJob?.steps ?? [])
      .map((step) => step.run ?? "")
      .join("\n");
    expect(companionRuns).toContain("make check-companion-cloud");

    const pruneRun = (ci.jobs["prune-caches"]?.steps ?? [])
      .map((step) => step.run ?? "")
      .join("\n");
    expect(pruneRun).toContain("--keep-latest go-companion-cloud-Linux-");
    expect(pruneRun).toContain(
      "--keep-latest gomod-companion-cloud-v1-Linux-X64-",
    );
  });

  it("wires full recursive Tear formal verification into package.json, Makefile, check action, and CI (#1058)", () => {
    const rootPkg = JSON.parse(readText("package.json")) as {
      scripts?: Record<string, string>;
    };
    expect(rootPkg.scripts?.["test:tear"]).toBe(
      "node evolution/guards/run-tear-suite.mjs --runs 200",
    );
    expect(rootMakefile).toContain("check-tear:\n\tpnpm test:tear");

    expect(ci.jobs.changes?.outputs?.tear).toBe(
      "${{ steps.filter.outputs.tear }}",
    );
    const tearJob = ci.jobs.tear;
    expect(tearJob?.name).toBe("check (tear)");
    const bunStep = (tearJob?.steps ?? []).find((step) =>
      String(step.uses ?? "").startsWith("oven-sh/setup-bun@"),
    );
    expect(bunStep).toBeDefined();
    const checkStep = (tearJob?.steps ?? []).find(
      (step) => step.uses === "./.github/actions/check",
    );
    expect(checkStep?.with?.app).toBe("tear");

    const planRun =
      checkAction.runs.steps.find((step) => step.id === "plan")?.run ?? "";
    expect(planRun).toContain("tear)");
  });

  it("splits Go requestlog coverage into warm Go targets and keeps repository-gate JS-only", () => {
    expect(parseCoverageArgs([])).toEqual({ suite: "all" });
    expect(parseCoverageArgs(["--suite", "js"])).toEqual({ suite: "js" });
    expect(parseCoverageArgs(["--suite", "go-teamhub"])).toEqual({
      suite: "go-teamhub",
    });
    expect(parseCoverageArgs(["--suite", "go-relay"])).toEqual({
      suite: "go-relay",
    });
    expect(parseCoverageArgs(["--suite", "go-mobile"])).toEqual({
      suite: "go-mobile",
    });
    expect(() => parseCoverageArgs(["--suite", "invalid"])).toThrow(/--suite/);
    expect(() => parseCoverageArgs(["--unknown"])).toThrow(/Unknown argument/);

    expect(rootMakefile).toContain(
      "node scripts/ci/coverage-threshold.mjs --suite js",
    );
    expect(rootMakefile).toContain(
      "node scripts/ci/coverage-threshold.mjs --suite go-teamhub",
    );
    const relayMakefile = readText("apps/relay/Makefile");
    expect(relayMakefile).toContain(
      "node ../../scripts/ci/coverage-threshold.mjs --suite go-relay",
    );
    const hybrid = readText("mobile/scripts/check-hybrid-v2.sh");
    expect(hybrid).toContain(
      'node "${REPO_ROOT}/scripts/ci/coverage-threshold.mjs" --suite go-mobile',
    );
  });

  it("aligns teamhub_migrations and node_services_postgres on CGO_ENABLED=0 -trimpath", () => {
    const migrationsRuns = (ci.jobs.teamhub_migrations?.steps ?? [])
      .map((step) => step.run ?? "")
      .join("\n");
    expect(migrationsRuns).toContain(
      "CGO_ENABLED=0 ./scripts/with-test-database.sh go test -trimpath -tags=integration_migration_history",
    );

    const pgRuns = (ci.jobs.node_services_postgres?.steps ?? [])
      .map((step) => step.run ?? "")
      .join("\n");
    expect(pgRuns).toContain("CGO_ENABLED=0 go build -trimpath");
    expect(pgRuns).not.toContain("go run ./cmd/migrate");
  });
});
