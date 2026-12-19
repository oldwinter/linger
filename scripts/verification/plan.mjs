import { createServer } from "node:net";
import { once } from "node:events";

export async function ports() {
  const servers = [];
  const env = {};
  try {
    for (const name of ["WEB", "CONTROL", "TEAMHUB", "RUNTIME", "POSTGRES"]) {
      const server = createServer();
      servers.push(server);
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      env["PLAYWRIGHT_ROOM_DOCUMENT_" + name + "_PORT"] = String(
        server.address().port,
      );
    }
    env.TEAMHUB_TEST_POSTGRES_PORT = env.PLAYWRIGHT_ROOM_DOCUMENT_POSTGRES_PORT;
    return env;
  } finally {
    await Promise.all(
      servers.map((server) => new Promise((resolve) => server.close(resolve))),
    );
  }
}

function vitest(dir, ...files) {
  return {
    vitest: files,
    command: (report) => [
      "pnpm",
      "--dir",
      dir,
      "exec",
      "vitest",
      "run",
      "--maxWorkers=1",
      "--retry=0",
      "--no-allowOnly",
      "--reporter=verbose",
      "--reporter=json",
      "--outputFile.json=" + report,
      ...files,
    ],
  };
}

function go(dir, pkg, names, rapid = false) {
  const integration = pkg === "integration";
  return {
    go: names,
    database: integration,
    command: () => [
      ...(integration ? ["scripts/verification/with-test-database.sh"] : []),
      "go",
      "-C",
      dir,
      "test",
      "-json",
      "-parallel=1",
      "-count=1",
      "-run",
      "^(" + names.join("|") + ")$",
      integration ? "./tests/integration" : "./internal/" + pkg,
      ...(rapid ? ["-rapid.seed=1768"] : []),
    ],
  };
}

function browser(name, minimum) {
  return {
    e2e: minimum,
    filtered: name === "smoke",
    command: (report) => [
      "pnpm",
      "test:e2e:" + name,
      "--workers",
      "1",
      "--retries",
      "0",
      "--reporter",
      "list,junit",
      "--output",
      report,
    ],
  };
}

function playwright(shard) {
  return {
    playwright: shard,
    database: true,
    command: (report) => [
      "pnpm",
      "test:e2e:room-document",
      "--forbid-only",
      "--retries=0",
      "--reporter=list,json,junit",
      "--output",
      report + "-results",
    ],
  };
}

const documentCheck = [
  "node",
  ".agents/skills/document-durability/scripts/check.mjs",
];
export const stages = {
  static: {
    command: (_, base) => [
      "bash",
      "scripts/ci/check-changed-files.sh",
      base,
      "--worktree",
    ],
  },
  harness: vitest(
    ".",
    "e2e/playwright-config.test.ts",
    "e2e/e2e-config.test.ts",
    "scripts/verification/verification.test.ts",
  ),
  unit: vitest(
    "apps/web",
    "src/features/library/use-library-bulk-actions.test.tsx",
    "src/app/route-error-surfaces.test.tsx",
  ),
  smoke: browser("smoke", 7),
  build: {
    asset: "apps/web/dist/index.html",
    command: () => ["pnpm", "--filter", "@linger/web", "run", "build:assets"],
  },
  property: vitest(".", "scripts/verification/dashboard.property.test.ts"),
  document: vitest(
    "apps/node-services",
    "tests/document/document-changes.api.test.ts",
    "tests/document/document-runtime-invariants.property.test.ts",
  ),
  reconnect: go(
    "apps/computer/local-daemon",
    "daemon",
    [
      "TestRestartedDaemonRejectsUnacceptedOperationFromEarlierEpochWithoutDuplicateExecution",
      "TestSameDaemonRejectsUnreceivedStartFromEarlierEpochAsRetryableNotAdmitted",
      "TestPropertyConnectionWelcomeEpochStateMachine_6b73e87b5",
    ],
    true,
  ),
  privacy: go(
    "apps/computer/local-daemon",
    "privacy",
    ["TestPropertyAirlockIgnoresSpoofedClientDecisionHeader"],
    true,
  ),
  integration: go("apps/teamhub", "integration", [
    "TestHumanCancelsBackgroundTask",
    "TestQuickAskRetryAfterLostResponseCommitsOneMessage",
    "TestDocumentBodySaveOnAStaleBaseChangesNothing",
    "TestUnifiedDocumentSemanticMutationReportsAStaleExpectedRevision",
    "TestEventListenerP1QuietWakeBudgetIdempotentRetryAndDeleteCancelsWake",
    "TestCancelRunAuthOrderArchiveIdempotencyAndTenantIDReplay",
  ]),
  web: browser("web", 31),
  real: browser("real", 5),
  "playwright-1": playwright(1),
  "playwright-2": playwright(2),
  "playwright-3": playwright(3),
  counterexample: {
    violation: "ResidentHasAppliedChange",
    command: () => [...documentCheck, "--counterexample"],
  },
  durability: {
    command: () => documentCheck,
    invariants: [
      "NoDeadlock",
      "CommittedEditsPreserved",
      "ResidentHasAppliedChange",
    ],
  },
  lifecycle: {
    command: () => [
      "node",
      ".agents/skills/runner-operation-lifecycle/scripts/check.mjs",
    ],
    invariants: [
      "NoDeadlock",
      "LeaseCountersConsistent",
      "NoExecutionAfterAcceptance",
      "AtMostOneNativeExecution",
      "TerminalOperationReleasesLease",
      "ReplacementConnectionIsolated",
      "ProbeIsolation",
      "ProbeWaveConsistent",
      "BoundedAntigravityRecovery",
    ],
  },
  tear: {
    tear: true,
    command: (report) => ["pnpm", "test:tear", "--formal-out", report],
  },
};

export function plan([mode, ...names]) {
  if (mode === "layer") {
    names = names.flatMap((name) =>
      name === "playwright"
        ? ["build", "playwright-1", "playwright-2", "playwright-3"]
        : [name],
    );
  }
  if (mode === "quick" && !names.length)
    return ["static", "harness", "unit", "smoke"];
  // The Web suite includes every smoke case.
  if (mode === "full" && !names.length)
    return Object.keys(stages).filter((name) => name !== "smoke");
  if (
    mode === "layer" &&
    names.length &&
    names.every((name) => Object.hasOwn(stages, name))
  )
    return [...new Set(names)];
  throw new Error(
    "Expected quick, full or layer followed by one or more of " +
      Object.keys(stages).join(", "),
  );
}
