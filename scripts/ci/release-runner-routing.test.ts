import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
const releaseWorkflowPath = path.join(
  repoRoot,
  ".github/workflows/release.yml",
);

interface WorkflowStep {
  id?: string;
  name?: string;
  if?: string;
  uses?: string;
  shell?: string;
  run?: string;
  with?: Record<string, unknown>;
}

interface WorkflowJob {
  name?: string;
  if?: string;
  uses?: string;
  "runs-on"?: unknown;
  needs?: string | string[];
  steps?: WorkflowStep[];
}

interface ParsedWorkflow {
  name?: string;
  on?: Record<string, unknown>;
  jobs?: Record<string, WorkflowJob>;
}

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function readReleaseWorkflow(): { raw: string; parsed: ParsedWorkflow } {
  const raw = readFileSync(releaseWorkflowPath, "utf8");
  const parsed: unknown = parseYaml(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(
      "Expected .github/workflows/release.yml to parse as an object",
    );
  }
  return { raw, parsed: parsed as ParsedWorkflow };
}

function evaluateReleaseRunsOn(
  runsOn: unknown,
  context: {
    eventName: string;
    releaseControlRunner: string;
    releaseLinuxRunner?: string;
    releaseMacosRunner?: string;
    releaseWindowsRunner?: string;
  },
): string {
  expect(typeof runsOn).toBe("string");
  const raw = String(runsOn).trim();
  const match = /^\$\{\{\s*([\s\S]+?)\s*\}\}$/.exec(raw);
  if (!match?.[1]) return raw;

  let expr = match[1];
  const replacements: ReadonlyArray<readonly [string, string]> = [
    ["github.event_name", JSON.stringify(context.eventName)],
    [
      "vars.RELEASE_CONTROL_RUNNER",
      JSON.stringify(context.releaseControlRunner),
    ],
    [
      "vars.RELEASE_LINUX_RUNNER",
      JSON.stringify(context.releaseLinuxRunner ?? ""),
    ],
    [
      "vars.RELEASE_MACOS_RUNNER",
      JSON.stringify(context.releaseMacosRunner ?? ""),
    ],
    [
      "vars.RELEASE_WINDOWS_RUNNER",
      JSON.stringify(context.releaseWindowsRunner ?? ""),
    ],
  ];
  for (const [token, literal] of replacements) {
    expr = expr.replaceAll(token, literal);
  }

  expect(expr).toMatch(/^[A-Za-z0-9_./:\s"'|&=!()-]+$/);
  const fn = new Function(`return (${expr});`) as () => unknown;
  return String(fn());
}

function createFakeBinDir(root: string, tools: Record<string, string>): string {
  const binDir = path.join(root, "bin");
  mkdirSync(binDir, { recursive: true });
  for (const [name, script] of Object.entries(tools)) {
    const toolPath = path.join(binDir, name);
    writeFileSync(toolPath, script, "utf8");
    chmodSync(toolPath, 0o755);
  }
  return binDir;
}

describe("LingerX release.yml lightweight control runner routing & hygiene", () => {
  const CONTROL_JOBS: ReadonlyArray<{
    id: string;
    fallbackRunner: string;
  }> = [
    { id: "prepare", fallbackRunner: "ubuntu-24.04" },
    { id: "release", fallbackRunner: "ubuntu-24.04" },
    { id: "publish-android-infer-pack", fallbackRunner: "ubuntu-24.04" },
    { id: "prune-caches", fallbackRunner: "ubuntu-slim" },
  ];

  it("restricts release.yml triggers to trusted repository events (no fork PR triggers)", () => {
    const { raw, parsed } = readReleaseWorkflow();
    const triggers = Object.keys(parsed.on ?? {}).sort();
    expect(triggers).toEqual(["push", "workflow_dispatch"]);

    const pushTrigger = parsed.on?.push;
    expect(pushTrigger).toEqual({ tags: ["v*"] });

    expect(raw).toContain("vars.RELEASE_CONTROL_RUNNER");
    expect(raw).toContain("never on");
    expect(raw).toContain("pull_request");
  });

  it("routes all lightweight control/finalize jobs via vars.RELEASE_CONTROL_RUNNER with safe hosted fallbacks", () => {
    const { parsed } = readReleaseWorkflow();
    const jobs = parsed.jobs ?? {};

    for (const { id, fallbackRunner } of CONTROL_JOBS) {
      const job = jobs[id];
      expect(job, `missing job ${id}`).toBeDefined();
      const runsOn = job?.["runs-on"];

      // Default fallback when RELEASE_CONTROL_RUNNER is unset/empty.
      for (const eventName of ["push", "workflow_dispatch"]) {
        expect(
          evaluateReleaseRunsOn(runsOn, {
            eventName,
            releaseControlRunner: "",
          }),
          `${id} unset fallback on ${eventName}`,
        ).toBe(fallbackRunner);

        // Custom self-hosted runner label (e.g. linger-185-linux) when configured.
        expect(
          evaluateReleaseRunsOn(runsOn, {
            eventName,
            releaseControlRunner: "linger-185-linux",
          }),
          `${id} custom runner on ${eventName}`,
        ).toBe("linger-185-linux");
      }

      // Defense-in-depth: hypothetical PR events never route to self-hosted control runner.
      for (const untrustedEvent of ["pull_request", "pull_request_target"]) {
        expect(
          evaluateReleaseRunsOn(runsOn, {
            eventName: untrustedEvent,
            releaseControlRunner: "linger-185-linux",
          }),
          `${id} must fail closed on ${untrustedEvent}`,
        ).toBe(fallbackRunner);
      }

      // Lightweight control jobs must never require sudo or apt-get.
      const combinedRun = (job?.steps ?? [])
        .map((step) => step.run ?? "")
        .join("\n");
      expect(combinedRun, `${id} must not use sudo`).not.toMatch(/\bsudo\b/);
      expect(combinedRun, `${id} must not use apt-get`).not.toMatch(
        /\bapt-get\b/,
      );
    }

    // Exactly the 4 lightweight control/finalize jobs use RELEASE_CONTROL_RUNNER;
    // heavy build/smoke jobs keep their independent runner variables and never use CI_* vars.
    const controlRunnerJobs = Object.entries(jobs)
      .filter(([, job]) =>
        String(job["runs-on"] ?? "").includes("RELEASE_CONTROL_RUNNER"),
      )
      .map(([jobId]) => jobId)
      .sort();
    expect(controlRunnerJobs).toEqual(
      CONTROL_JOBS.map((entry) => entry.id).sort(),
    );

    for (const [jobId, job] of Object.entries(jobs)) {
      expect(
        String(job["runs-on"] ?? ""),
        `${jobId} must not share CI_*_LINUX_RUNNER pools`,
      ).not.toContain("CI_");
    }

    expect(jobs.build?.["runs-on"]).toBe(
      "${{ vars.RELEASE_MACOS_RUNNER || 'macos-26' }}",
    );
    expect(jobs["build-linux"]?.["runs-on"]).toBe(
      "${{ vars.RELEASE_LINUX_RUNNER || 'ubuntu-24.04' }}",
    );
    expect(jobs["build-win32"]?.["runs-on"]).toBe(
      "${{ vars.RELEASE_LINUX_RUNNER || 'ubuntu-24.04' }}",
    );
    expect(jobs["windows-smoke"]?.["runs-on"]).toBe(
      "${{ vars.RELEASE_WINDOWS_RUNNER || 'windows-2022' }}",
    );
    expect(jobs["build-android"]?.["runs-on"]).toBe("ubuntu-24.04");
  });

  it("verifies required CLI tools before downloading artifacts and cleans up release staging with if: always()", () => {
    const { parsed } = readReleaseWorkflow();
    const releaseSteps = parsed.jobs?.release?.steps ?? [];

    const preflightIdx = releaseSteps.findIndex(
      (step) => step.name === "Verify release runner tools and clean staging",
    );
    const firstDownloadIdx = releaseSteps.findIndex((step) =>
      String(step.uses ?? "").startsWith("actions/download-artifact@"),
    );
    const dryRunUploadIdx = releaseSteps.findIndex(
      (step) => step.name === "Upload dry-run verification summary",
    );
    const cleanupIdx = releaseSteps.findIndex(
      (step) => step.name === "Clean up release staging artifacts",
    );

    expect(preflightIdx).toBeGreaterThan(0);
    expect(firstDownloadIdx).toBeGreaterThan(preflightIdx);
    expect(dryRunUploadIdx).toBeGreaterThan(firstDownloadIdx);
    expect(cleanupIdx).toBe(releaseSteps.length - 1);
    expect(cleanupIdx).toBeGreaterThan(dryRunUploadIdx);
    expect(releaseSteps[cleanupIdx]?.if).toBe("always()");

    const preflightScript = releaseSteps[preflightIdx]?.run ?? "";
    const cleanupScript = releaseSteps[cleanupIdx]?.run ?? "";

    const bashBin = existsSync("/bin/bash") ? "/bin/bash" : "bash";

    // Execute the real preflight script when jq is missing: fails fast with clear error.
    const missingToolRoot = makeTempDir("linger-release-preflight-missing-");
    const missingJqBin = createFakeBinDir(missingToolRoot, {
      node: "#!/bin/sh\nexit 0\n",
      gh: "#!/bin/sh\nexit 0\n",
      sha256sum: "#!/bin/sh\nexit 0\n",
      timeout: "#!/bin/sh\nexit 0\n",
      rm: "#!/bin/sh\nexit 0\n",
    });
    const missingJqResult = spawnSync(bashBin, ["-c", preflightScript], {
      cwd: missingToolRoot,
      encoding: "utf8",
      env: {
        PATH: missingJqBin,
        RUNNER_NAME: "linger-185-01",
      },
    });
    expect(missingJqResult.error).toBeUndefined();
    expect(missingJqResult.status).toBe(1);
    expect(missingJqResult.stdout).toContain("::error::");
    expect(missingJqResult.stdout).toContain("jq");
    expect(missingJqResult.stdout).toContain("RELEASE_CONTROL_RUNNER");

    // Execute the real preflight script when Node is too old (< 18): fails fast with version error.
    const oldNodeRoot = makeTempDir("linger-release-preflight-old-node-");
    const oldNodeBin = createFakeBinDir(oldNodeRoot, {
      node: '#!/bin/sh\nif [ "$1" = "-v" ]; then echo "v16.20.2"; exit 0; fi\nexit 1\n',
      gh: "#!/bin/sh\nexit 0\n",
      jq: "#!/bin/sh\nexit 0\n",
      sha256sum: "#!/bin/sh\nexit 0\n",
      timeout: "#!/bin/sh\nexit 0\n",
      rm: "#!/bin/sh\nexit 0\n",
    });
    const oldNodeResult = spawnSync(bashBin, ["-c", preflightScript], {
      cwd: oldNodeRoot,
      encoding: "utf8",
      env: {
        PATH: oldNodeBin,
        RUNNER_NAME: "linger-185-01",
      },
    });
    expect(oldNodeResult.error).toBeUndefined();
    expect(oldNodeResult.status).toBe(1);
    expect(oldNodeResult.stdout).toContain("Node.js >= 18");
    expect(oldNodeResult.stdout).toContain("v16.20.2");

    // Execute the real preflight script when all tools and Node >= 18 are present:
    // succeeds and removes stale staging artifacts before download-artifact runs.
    const okPreflightRoot = makeTempDir("linger-release-preflight-ok-");
    const okRunnerTemp = path.join(okPreflightRoot, "runner-temp");
    mkdirSync(path.join(okPreflightRoot, "release"), { recursive: true });
    mkdirSync(path.join(okRunnerTemp, "release-notes"), { recursive: true });
    mkdirSync(path.join(okRunnerTemp, "release-summary"), { recursive: true });
    writeFileSync(path.join(okPreflightRoot, "release", "stale.dmg"), "old");
    writeFileSync(path.join(okRunnerTemp, "update.pem"), "old-key");
    const okPreflightBin = createFakeBinDir(okPreflightRoot, {
      node: `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} "$@"\n`,
      gh: "#!/bin/sh\nexit 0\n",
      jq: "#!/bin/sh\nexit 0\n",
      sha256sum: "#!/bin/sh\nexit 0\n",
      timeout: "#!/bin/sh\nexit 0\n",
      rm: '#!/bin/sh\nexec /bin/rm "$@"\n',
    });
    const okPreflightResult = spawnSync(bashBin, ["-c", preflightScript], {
      cwd: okPreflightRoot,
      encoding: "utf8",
      env: {
        PATH: okPreflightBin,
        RUNNER_NAME: "linger-185-01",
        RUNNER_TEMP: okRunnerTemp,
      },
    });
    expect(okPreflightResult.error).toBeUndefined();
    expect(okPreflightResult.status, okPreflightResult.stderr).toBe(0);
    expect(existsSync(path.join(okPreflightRoot, "release"))).toBe(false);
    expect(existsSync(path.join(okRunnerTemp, "release-notes"))).toBe(false);
    expect(existsSync(path.join(okRunnerTemp, "release-summary"))).toBe(false);
    expect(existsSync(path.join(okRunnerTemp, "update.pem"))).toBe(false);

    // Execute the real cleanup script against simulated staging and RUNNER_TEMP artifacts.
    const cleanupRoot = makeTempDir("linger-release-cleanup-");
    const runnerTemp = path.join(cleanupRoot, "runner-temp");
    mkdirSync(path.join(cleanupRoot, "release"), { recursive: true });
    mkdirSync(path.join(runnerTemp, "release-notes"), { recursive: true });
    mkdirSync(path.join(runnerTemp, "release-summary"), { recursive: true });
    writeFileSync(
      path.join(cleanupRoot, "release", "LingerX-0.14.0-linux-x64.tar.gz"),
      "payload",
    );
    writeFileSync(
      path.join(runnerTemp, "release-notes", "RELEASE_NOTES.md"),
      "notes",
    );
    writeFileSync(
      path.join(runnerTemp, "release-summary", "manifest.json"),
      "{}",
    );
    writeFileSync(path.join(runnerTemp, "update.pem"), "secret-key");
    writeFileSync(path.join(runnerTemp, "keep-unrelated.txt"), "keep");

    const cleanupResult = spawnSync("bash", ["-c", cleanupScript], {
      cwd: cleanupRoot,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        RUNNER_TEMP: runnerTemp,
      },
    });
    expect(cleanupResult.status, cleanupResult.stderr).toBe(0);
    expect(existsSync(path.join(cleanupRoot, "release"))).toBe(false);
    expect(existsSync(path.join(runnerTemp, "release-notes"))).toBe(false);
    expect(existsSync(path.join(runnerTemp, "release-summary"))).toBe(false);
    expect(existsSync(path.join(runnerTemp, "update.pem"))).toBe(false);
    expect(existsSync(path.join(runnerTemp, "keep-unrelated.txt"))).toBe(true);

    // Cleanup remains safe when RUNNER_TEMP is unset.
    mkdirSync(path.join(cleanupRoot, "release"), { recursive: true });
    const unsetTempResult = spawnSync("bash", ["-c", cleanupScript], {
      cwd: cleanupRoot,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
      },
    });
    expect(unsetTempResult.status, unsetTempResult.stderr).toBe(0);
    expect(existsSync(path.join(cleanupRoot, "release"))).toBe(false);
  });

  it("verifies tools and cleans infer-pack staging in publish-android-infer-pack, prepare, and prune-caches", () => {
    const { parsed } = readReleaseWorkflow();

    // publish-android-infer-pack preflight + always() local cleanup + success()-only remote prune
    const packSteps = parsed.jobs?.["publish-android-infer-pack"]?.steps ?? [];
    const packPreflightIdx = packSteps.findIndex(
      (step) => step.name === "Verify release runner tools and clean staging",
    );
    const packDownloadIdx = packSteps.findIndex((step) =>
      String(step.uses ?? "").startsWith("actions/download-artifact@"),
    );
    const packPublishIdx = packSteps.findIndex(
      (step) =>
        step.name ===
        "Publish signed infer_pack_base_arm64 Split APK to companion packs tag",
    );
    const packCleanupIdx = packSteps.findIndex(
      (step) => step.name === "Clean up infer-pack staging artifacts",
    );
    const packPruneIdx = packSteps.findIndex(
      (step) =>
        step.name === "Prune published android-infer-pack staging artifact",
    );
    expect(packPreflightIdx).toBe(0);
    expect(packDownloadIdx).toBeGreaterThan(packPreflightIdx);
    expect(packPublishIdx).toBeGreaterThan(packDownloadIdx);
    expect(packCleanupIdx).toBeGreaterThan(packPublishIdx);
    expect(packSteps[packCleanupIdx]?.if).toBe("always()");
    expect(packPruneIdx).toBe(packSteps.length - 1);
    expect(packPruneIdx).toBeGreaterThan(packCleanupIdx);
    expect(packSteps[packPruneIdx]?.if).toBe("success()");
    expect(packSteps[packPruneIdx]?.run ?? "").not.toContain("infer-pack/");

    const bashBin = existsSync("/bin/bash") ? "/bin/bash" : "bash";
    const packPreflightScript = packSteps[packPreflightIdx]?.run ?? "";

    // Missing jq fails fast in publish-android-infer-pack preflight.
    const packMissingJqRoot = makeTempDir("linger-infer-pack-missing-jq-");
    const packMissingJqBin = createFakeBinDir(packMissingJqRoot, {
      gh: "#!/bin/sh\nexit 0\n",
      sha256sum: "#!/bin/sh\nexit 0\n",
      timeout: "#!/bin/sh\nexit 0\n",
      rm: "#!/bin/sh\nexit 0\n",
    });
    const packMissingJqResult = spawnSync(
      bashBin,
      ["-c", packPreflightScript],
      {
        cwd: packMissingJqRoot,
        encoding: "utf8",
        env: {
          PATH: packMissingJqBin,
          RUNNER_NAME: "linger-185-01",
        },
      },
    );
    expect(packMissingJqResult.error).toBeUndefined();
    expect(packMissingJqResult.status).toBe(1);
    expect(packMissingJqResult.stdout).toContain("::error::");
    expect(packMissingJqResult.stdout).toContain("jq");

    // Missing timeout fails fast in publish-android-infer-pack preflight.
    const packMissingTimeoutRoot = makeTempDir(
      "linger-infer-pack-missing-timeout-",
    );
    const packMissingTimeoutBin = createFakeBinDir(packMissingTimeoutRoot, {
      gh: "#!/bin/sh\nexit 0\n",
      jq: "#!/bin/sh\nexit 0\n",
      sha256sum: "#!/bin/sh\nexit 0\n",
      rm: "#!/bin/sh\nexit 0\n",
    });
    const packMissingTimeoutResult = spawnSync(
      bashBin,
      ["-c", packPreflightScript],
      {
        cwd: packMissingTimeoutRoot,
        encoding: "utf8",
        env: {
          PATH: packMissingTimeoutBin,
          RUNNER_NAME: "linger-185-01",
        },
      },
    );
    expect(packMissingTimeoutResult.error).toBeUndefined();
    expect(packMissingTimeoutResult.status).toBe(1);
    expect(packMissingTimeoutResult.stdout).toContain("::error::");
    expect(packMissingTimeoutResult.stdout).toContain("timeout");

    // All required tools present: preflight succeeds and cleans stale infer-pack/.
    const packOkRoot = makeTempDir("linger-infer-pack-preflight-ok-");
    mkdirSync(path.join(packOkRoot, "infer-pack"), { recursive: true });
    writeFileSync(path.join(packOkRoot, "infer-pack", "stale.apk"), "old");
    const packOkBin = createFakeBinDir(packOkRoot, {
      gh: "#!/bin/sh\nexit 0\n",
      jq: "#!/bin/sh\nexit 0\n",
      sha256sum: "#!/bin/sh\nexit 0\n",
      timeout: "#!/bin/sh\nexit 0\n",
      rm: '#!/bin/sh\nexec /bin/rm "$@"\n',
    });
    const packOkResult = spawnSync(bashBin, ["-c", packPreflightScript], {
      cwd: packOkRoot,
      encoding: "utf8",
      env: {
        PATH: packOkBin,
        RUNNER_NAME: "linger-185-01",
      },
    });
    expect(packOkResult.error).toBeUndefined();
    expect(packOkResult.status, packOkResult.stderr).toBe(0);
    expect(existsSync(path.join(packOkRoot, "infer-pack"))).toBe(false);

    const packRoot = makeTempDir("linger-infer-pack-cleanup-");
    mkdirSync(path.join(packRoot, "infer-pack"), { recursive: true });
    writeFileSync(
      path.join(packRoot, "infer-pack", "SHA256SUMS.txt"),
      "deadbeef  file.apk\n",
    );
    const packCleanupResult = spawnSync(
      "bash",
      ["-c", packSteps[packCleanupIdx]?.run ?? ""],
      {
        cwd: packRoot,
        encoding: "utf8",
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
      },
    );
    expect(packCleanupResult.status, packCleanupResult.stderr).toBe(0);
    expect(existsSync(path.join(packRoot, "infer-pack"))).toBe(false);

    // prepare and prune-caches check Node >= 18 before running Node scripts.
    const prepareRun = (parsed.jobs?.prepare?.steps ?? [])
      .map((step) => step.run ?? "")
      .join("\n");
    expect(prepareRun).toContain("for tool in node sed tee");
    expect(prepareRun).toContain("Node.js >= 18");
    expect(prepareRun.indexOf("for tool in node sed tee")).toBeLessThan(
      prepareRun.indexOf("node scripts/ci/changelog.mjs"),
    );

    const pruneRun = (parsed.jobs?.["prune-caches"]?.steps ?? [])
      .map((step) => step.run ?? "")
      .join("\n");
    expect(pruneRun).toContain("command -v node");
    expect(pruneRun).toContain("Node.js >= 18");
    expect(pruneRun.indexOf("command -v node")).toBeLessThan(
      pruneRun.indexOf("node scripts/ci/prune-actions-caches.mjs"),
    );
  });
});
