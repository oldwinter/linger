import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  LOCK_OWNER_FILE,
  WEB_ESLINT_MAX_OLD_SPACE_SIZE_MB,
  acquirePreflightLock,
  buildExecutionSteps,
  chunkArgsByLength,
  collectChangedFiles,
  computeGoTargets,
  computePreflightPlan,
  executePreflightPlan,
  findColocatedTests,
  formatTargetsReport,
  parseCliArgs,
  reclaimStaleLockDir,
  releasePreflightLock,
  resolveBaseRef,
  resolveDefaultLockDir,
  resolveLocalMaxWorkers,
  resolveRatchetsCommand,
  runRatchetsMode,
} from "./preflight-changed.mjs";
import {
  parseBoundedWorkerOverride,
  resolveVitestMaxWorkers,
} from "./vitest-max-workers.mjs";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const PREFLIGHT_CLI = path.join(REPO_ROOT, "scripts/preflight-changed.mjs");

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeText(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
}

function runGit(cwd: string, args: string[]): string {
  return execFileSync("git", ["-c", "core.autocrlf=false", ...args], {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Preflight Test",
      GIT_AUTHOR_EMAIL: "preflight-test@example.invalid",
      GIT_COMMITTER_NAME: "Preflight Test",
      GIT_COMMITTER_EMAIL: "preflight-test@example.invalid",
    },
  });
}

afterEach(() => {
  vi.unstubAllEnvs();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("resolveLocalMaxWorkers", () => {
  it("preserves CI defaults unchanged even when LINGER_LOCAL_MAX_WORKERS or CLI override is set", () => {
    expect(
      resolveLocalMaxWorkers({
        env: { CI: "true", LINGER_LOCAL_MAX_WORKERS: "1" },
        cliMaxWorkers: 1,
        ciDefault: 4,
        cpuCount: 8,
      }),
    ).toEqual({ workers: 4, source: "ci", isCi: true });

    expect(
      resolveLocalMaxWorkers({
        env: { CI: "1", LINGER_LOCAL_MAX_WORKERS: "2" },
        ciDefault: undefined,
        cpuCount: 8,
      }),
    ).toEqual({ workers: undefined, source: "ci", isCi: true });
  });

  it("caps local default workers conservatively to prevent multi-agent OOM", () => {
    expect(
      resolveLocalMaxWorkers({ env: {}, ciDefault: 4, cpuCount: 16 }),
    ).toEqual({ workers: 2, source: "default", isCi: false });

    expect(
      resolveLocalMaxWorkers({
        env: { CI: "false" },
        ciDefault: 4,
        cpuCount: 1,
      }),
    ).toEqual({ workers: 1, source: "default", isCi: false });

    expect(
      resolveLocalMaxWorkers({ env: { CI: "0" }, ciDefault: 4, cpuCount: 8 }),
    ).toEqual({ workers: 2, source: "default", isCi: false });
  });

  it("honors valid LINGER_LOCAL_MAX_WORKERS and CLI overrides locally, ignoring invalid values", () => {
    expect(
      resolveLocalMaxWorkers({
        env: { LINGER_LOCAL_MAX_WORKERS: "1" },
        ciDefault: 4,
        cpuCount: 8,
      }),
    ).toEqual({ workers: 1, source: "env", isCi: false });

    expect(
      resolveLocalMaxWorkers({
        env: { LINGER_LOCAL_MAX_WORKERS: "4" },
        ciDefault: 4,
        cpuCount: 8,
      }),
    ).toEqual({ workers: 4, source: "env", isCi: false });

    expect(
      resolveLocalMaxWorkers({
        env: { LINGER_LOCAL_MAX_WORKERS: "4" },
        cliMaxWorkers: 1,
        ciDefault: 4,
        cpuCount: 8,
      }),
    ).toEqual({ workers: 1, source: "cli", isCi: false });

    for (const invalid of [
      "",
      "0",
      "-2",
      "1.5",
      "abc",
      "NaN",
      "Infinity",
      "99999999999999999999999999",
    ]) {
      expect(
        resolveLocalMaxWorkers({
          env: { LINGER_LOCAL_MAX_WORKERS: invalid },
          ciDefault: 4,
          cpuCount: 8,
        }),
        `invalid value: ${invalid}`,
      ).toEqual({ workers: 2, source: "default", isCi: false });
    }
  });

  it("clamps oversized LINGER_LOCAL_MAX_WORKERS and CLI overrides to availableParallelism (N6)", () => {
    expect(
      resolveLocalMaxWorkers({
        env: { LINGER_LOCAL_MAX_WORKERS: "999999" },
        ciDefault: 4,
        cpuCount: 6,
      }),
    ).toEqual({ workers: 6, source: "env", isCi: false });

    expect(
      resolveLocalMaxWorkers({
        env: {},
        cliMaxWorkers: 999999,
        ciDefault: 4,
        cpuCount: 4,
      }),
    ).toEqual({ workers: 4, source: "cli", isCi: false });

    expect(parseBoundedWorkerOverride("999999", 8)).toBe(8);
    expect(parseBoundedWorkerOverride("Infinity", 8)).toBeNull();
    expect(
      parseBoundedWorkerOverride("99999999999999999999999999999", 8),
    ).toBeNull();

    expect(
      resolveVitestMaxWorkers(4, {
        env: { CI: "", LINGER_LOCAL_MAX_WORKERS: "999999" },
        cpuCount: 5,
      }),
    ).toBe(5);
    expect(
      resolveVitestMaxWorkers(4, {
        env: { CI: "true", LINGER_LOCAL_MAX_WORKERS: "999999" },
        cpuCount: 1,
      }),
    ).toBe(4);
  });
});

describe("vitest.config.ts local worker caps and CI parity", () => {
  const configs: Array<{
    relPath: string;
    expectedCi: number | undefined;
  }> = [
    { relPath: "vitest.config.ts", expectedCi: 4 },
    { relPath: "apps/web/vitest.config.ts", expectedCi: 4 },
    { relPath: "apps/desktop/vitest.config.ts", expectedCi: 3 },
    { relPath: "apps/computer/vitest.config.ts", expectedCi: 4 },
    { relPath: "apps/voice-runtime/vitest.config.ts", expectedCi: undefined },
    {
      relPath: "packages/local-installation/vitest.config.ts",
      expectedCi: process.platform === "win32" ? 2 : 6,
    },
    { relPath: "apps/teamhub-cli/vitest.config.ts", expectedCi: 2 },
    { relPath: "apps/node-services/vitest.config.ts", expectedCi: 3 },
  ];

  it.each(configs)(
    "$relPath keeps CI maxWorkers unchanged and respects/clamps LINGER_LOCAL_MAX_WORKERS locally",
    async ({ relPath, expectedCi }) => {
      const url = pathToFileURL(path.join(REPO_ROOT, relPath)).href;
      const source = fs.readFileSync(path.join(REPO_ROOT, relPath), "utf8");
      expect(source).toContain("scripts/vitest-max-workers.mjs");

      vi.stubEnv("CI", "true");
      vi.stubEnv("LINGER_LOCAL_MAX_WORKERS", "1");
      const ciMod = (await import(`${url}?preflightTest=ci`)) as {
        default: { test?: { maxWorkers?: number } };
      };
      expect(ciMod.default.test?.maxWorkers).toBe(expectedCi);

      vi.stubEnv("CI", "");
      vi.stubEnv("LINGER_LOCAL_MAX_WORKERS", "1");
      const localOneMod = (await import(`${url}?preflightTest=local1`)) as {
        default: { test?: { maxWorkers?: number } };
      };
      expect(localOneMod.default.test?.maxWorkers).toBe(1);

      vi.stubEnv("CI", "");
      vi.stubEnv("LINGER_LOCAL_MAX_WORKERS", "999999");
      const localClampedMod = (await import(
        `${url}?preflightTest=localClamped`
      )) as {
        default: { test?: { maxWorkers?: number } };
      };
      expect(localClampedMod.default.test?.maxWorkers).toBe(
        Math.max(1, os.availableParallelism()),
      );

      vi.stubEnv("CI", "");
      vi.stubEnv("LINGER_LOCAL_MAX_WORKERS", "");
      const localDefaultMod = (await import(
        `${url}?preflightTest=localDefault`
      )) as {
        default: { test?: { maxWorkers?: number } };
      };
      expect(localDefaultMod.default.test?.maxWorkers).toBeLessThanOrEqual(2);
      expect(localDefaultMod.default.test?.maxWorkers).toBeGreaterThanOrEqual(
        1,
      );
    },
  );
});

describe("chunkArgsByLength", () => {
  it("splits long argument lists under Windows and POSIX character limits", () => {
    expect(chunkArgsByLength([])).toEqual([]);

    const paths = Array.from(
      { length: 20 },
      (_, i) =>
        `apps/web/src/features/rooms/component-${String(i).padStart(2, "0")}.tsx`,
    );
    const chunks = chunkArgsByLength(paths, {
      maxChars: 220,
      maxItems: 100,
      baseLength: 40,
      platform: "win32",
    });

    expect(chunks.length).toBeGreaterThan(2);
    expect(chunks.flat()).toEqual(paths);
    for (const chunk of chunks) {
      const totalChars =
        40 + chunk.reduce((sum, item) => sum + item.length + 3, 0);
      expect(totalChars).toBeLessThanOrEqual(220);
    }
  });

  it("caps chunks by maxItems and emits a single chunk for an oversized path", () => {
    const small = ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts"];
    expect(chunkArgsByLength(small, { maxChars: 10_000, maxItems: 2 })).toEqual(
      [["a.ts", "b.ts"], ["c.ts", "d.ts"], ["e.ts"]],
    );

    const oversized = "a/".repeat(200) + "very-long-file.test.ts";
    expect(
      chunkArgsByLength([oversized, "short.ts"], {
        maxChars: 50,
        maxItems: 10,
      }),
    ).toEqual([[oversized], ["short.ts"]]);
  });
});

describe("colocated Vitest and Go target computation", () => {
  it("discovers direct and colocated Vitest targets across apps and root scripts", () => {
    const root = makeTempDir("preflight-targets-");
    writeText(path.join(root, "scripts/foo.mjs"), "export const x = 1;\n");
    writeText(path.join(root, "scripts/foo.test.ts"), "export {};\n");
    writeText(
      path.join(root, "apps/node-services/src/memory/index.ts"),
      "export {};\n",
    );
    writeText(
      path.join(root, "apps/node-services/tests/memory/index.test.ts"),
      "export {};\n",
    );
    writeText(
      path.join(root, "apps/computer/tools/browser.mjs"),
      "export {};\n",
    );
    writeText(
      path.join(root, "apps/computer/tests/browser.test.ts"),
      "export {};\n",
    );
    writeText(
      path.join(root, "apps/web/src/components/button.tsx"),
      "export {};\n",
    );
    writeText(
      path.join(root, "apps/web/src/components/__tests__/button.test.tsx"),
      "export {};\n",
    );

    const tests = findColocatedTests(
      [
        "scripts/foo.mjs",
        "apps/node-services/src/memory/index.ts",
        "apps/computer/tools/browser.mjs",
        "apps/web/src/components/button.tsx",
      ],
      { rootDir: root },
    );

    expect(tests).toEqual([
      "apps/computer/tests/browser.test.ts",
      "apps/node-services/tests/memory/index.test.ts",
      "apps/web/src/components/__tests__/button.test.tsx",
      "scripts/foo.test.ts",
    ]);
  });

  it("maps changed Go files to owning modules and incremental packages, collapsing go.mod edits to ./...", () => {
    const root = makeTempDir("preflight-go-");
    writeText(path.join(root, "apps/teamhub/go.mod"), "module teamhub\n");
    writeText(
      path.join(root, "apps/teamhub/internal/app/handler.go"),
      "package app\n",
    );
    writeText(
      path.join(root, "apps/teamhub/internal/reminder/wake.go"),
      "package reminder\n",
    );
    writeText(
      path.join(root, "apps/computer/local-daemon/go.mod"),
      "module daemon\n",
    );
    writeText(
      path.join(root, "apps/computer/local-daemon/internal/daemon/run.go"),
      "package daemon\n",
    );

    const incremental = computeGoTargets(
      [
        "apps/teamhub/internal/app/handler.go",
        "apps/teamhub/internal/reminder/wake.go",
        "apps/teamhub/internal/deleted/gone.go",
        "apps/computer/local-daemon/internal/daemon/run.go",
      ],
      { rootDir: root },
    );

    expect(incremental).toEqual([
      {
        moduleDir: "apps/computer/local-daemon",
        packages: ["./internal/daemon"],
        packageChunks: [["./internal/daemon"]],
        changedFiles: ["apps/computer/local-daemon/internal/daemon/run.go"],
        moduleManifestChanged: false,
      },
      {
        moduleDir: "apps/teamhub",
        packages: ["./internal/app", "./internal/reminder"],
        packageChunks: [["./internal/app", "./internal/reminder"]],
        changedFiles: [
          "apps/teamhub/internal/app/handler.go",
          "apps/teamhub/internal/deleted/gone.go",
          "apps/teamhub/internal/reminder/wake.go",
        ],
        moduleManifestChanged: false,
      },
    ]);

    const manifestChanged = computeGoTargets(
      ["apps/teamhub/go.mod", "apps/teamhub/internal/app/handler.go"],
      { rootDir: root },
    );
    expect(manifestChanged).toEqual([
      expect.objectContaining({
        moduleDir: "apps/teamhub",
        packages: ["./..."],
        moduleManifestChanged: true,
      }),
    ]);
  });
});

describe("PR-4 ratchet compatibility and plan gates", () => {
  const fakeWorkspace = {
    "@linger/web": { directory: "apps/web", dependencies: [] },
  };

  it("uses unified scripts/ratchets/run-ratchets.mjs when present", () => {
    const root = makeTempDir("preflight-ratchet-unified-");
    writeText(
      path.join(root, "scripts/ratchets/run-ratchets.mjs"),
      "// stub\n",
    );
    writeText(
      path.join(root, "apps/web/package.json"),
      '{"name":"@linger/web","scripts":{"typecheck":"tsc"}}\n',
    );
    writeText(
      path.join(root, "apps/web/vitest.config.ts"),
      "export default {};\n",
    );
    writeText(path.join(root, "apps/web/src/app.tsx"), "export const a = 1;\n");

    const plan = computePreflightPlan({
      rootDir: root,
      changedFiles: ["apps/web/src/app.tsx"],
      baseRef: "oldwinter/main",
      mergeBase: "1234567890abcdef",
      workspace: fakeWorkspace,
      workers: { workers: 2, source: "default", isCi: false },
    });

    expect(plan.gates.ratchets).toEqual({
      run: true,
      mode: "unified",
      unifiedAvailable: true,
      reason: "scripts/ratchets/run-ratchets.mjs present",
      command: [
        "node",
        "scripts/ratchets/run-ratchets.mjs",
        "--check",
        "--base",
        "oldwinter/main",
      ],
    });
  });

  it("falls back to file-size-ratchet.mjs when PR-4 run-ratchets.mjs is absent and production source changed", () => {
    const root = makeTempDir("preflight-ratchet-fallback-");
    writeText(path.join(root, "scripts/file-size-ratchet.mjs"), "// stub\n");
    writeText(path.join(root, "apps/web/src/app.tsx"), "export const a = 1;\n");

    const withProdChange = computePreflightPlan({
      rootDir: root,
      changedFiles: ["apps/web/src/app.tsx"],
      baseRef: "oldwinter/main",
      mergeBase: "1234567890abcdef",
      workspace: fakeWorkspace,
      workers: { workers: 2, source: "default", isCi: false },
    });

    expect(withProdChange.gates.ratchets).toMatchObject({
      run: true,
      mode: "file-size-fallback",
      unifiedAvailable: false,
      command: ["node", "scripts/file-size-ratchet.mjs", "--check"],
    });

    const docsOnly = computePreflightPlan({
      rootDir: root,
      changedFiles: ["docs/readme.md"],
      baseRef: "oldwinter/main",
      mergeBase: "1234567890abcdef",
      workspace: fakeWorkspace,
      workers: { workers: 2, source: "default", isCi: false },
    });

    expect(docsOnly.gates.ratchets).toMatchObject({
      run: false,
      mode: "skipped",
      unifiedAvailable: false,
      command: null,
    });
    expect(docsOnly.gates.docLinks.run).toBe(true);
    expect(docsOnly.gates.agentContextBudget.run).toBe(false);
  });

  it("wires package.json scripts, Makefile check-ratchets fallback, and env-inventory tooling registry", () => {
    const pkg = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"),
    ) as { scripts: Record<string, string> };
    expect(pkg.scripts["preflight:changed"]).toBe(
      "node scripts/preflight-changed.mjs",
    );
    expect(pkg.scripts["test:targets"]).toBe(
      "node scripts/preflight-changed.mjs --targets",
    );
    expect(pkg.scripts["ratchets:check"]).toBe(
      "node scripts/preflight-changed.mjs --ratchets-only",
    );
    expect(pkg.scripts["ratchets:prune"]).toBe(
      "node scripts/preflight-changed.mjs --ratchets-prune",
    );

    const makefile = fs.readFileSync(path.join(REPO_ROOT, "Makefile"), "utf8");
    expect(makefile).toMatch(/^FAST_CHECKS\s*:=\s*.*\bcheck-ratchets\b/m);
    expect(makefile).toContain("$(wildcard scripts/ratchets/*.test.ts)");
    expect(makefile).toContain("check-ratchets:");
    expect(makefile).toContain("scripts/ratchets/run-ratchets.mjs");
    expect(makefile).toContain("node scripts/file-size-ratchet.mjs --check");

    const envInventory = JSON.parse(
      fs.readFileSync(
        path.join(REPO_ROOT, "scripts/env-inventory.json"),
        "utf8",
      ),
    ) as {
      tooling?: Record<string, { names: string[] }>;
    };
    expect(envInventory.tooling?.["local-preflight"]?.names).toContain(
      "LINGER_LOCAL_MAX_WORKERS",
    );
  });

  it("routes ratchets:check and ratchets:prune through unified runner when present and file-size-ratchet fallback otherwise (B3)", () => {
    const rootWithoutPr4 = makeTempDir("preflight-ratchets-nopr4-");
    writeText(
      path.join(rootWithoutPr4, "scripts/file-size-ratchet.mjs"),
      "// stub\n",
    );

    const fallbackCheck = resolveRatchetsCommand({
      mode: "check",
      rootDir: rootWithoutPr4,
      baseRef: "oldwinter/main",
    });
    expect(fallbackCheck).toMatchObject({
      engine: "file-size-fallback",
      args: ["scripts/file-size-ratchet.mjs", "--check"],
    });

    const fallbackPrune = resolveRatchetsCommand({
      mode: "prune",
      rootDir: rootWithoutPr4,
      baseRef: "oldwinter/main",
    });
    expect(fallbackPrune).toMatchObject({
      engine: "file-size-fallback",
      args: ["scripts/file-size-ratchet.mjs", "--update"],
    });

    const stderrLines: string[] = [];
    const fallbackRun = runRatchetsMode({
      mode: "check",
      rootDir: rootWithoutPr4,
      base: "oldwinter/main",
      logStderr: (msg: string) => stderrLines.push(msg),
      runStep: (step: { args: string[] }) => {
        expect(step.args).toEqual(["scripts/file-size-ratchet.mjs", "--check"]);
        return { ok: true, exitCode: 0, durationMs: 3 };
      },
    });
    expect(fallbackRun.ok).toBe(true);
    expect(fallbackRun.engine).toBe("file-size-fallback");
    expect(stderrLines.join("")).toContain("falling back");

    const rootWithPr4 = makeTempDir("preflight-ratchets-pr4-");
    writeText(
      path.join(rootWithPr4, "scripts/ratchets/run-ratchets.mjs"),
      "// stub\n",
    );
    expect(
      resolveRatchetsCommand({
        mode: "check",
        rootDir: rootWithPr4,
        baseRef: "oldwinter/main",
      }),
    ).toMatchObject({
      engine: "unified",
      args: [
        "scripts/ratchets/run-ratchets.mjs",
        "--check",
        "--base",
        "oldwinter/main",
      ],
    });
    expect(
      resolveRatchetsCommand({
        mode: "prune",
        rootDir: rootWithPr4,
        baseRef: "oldwinter/main",
      }),
    ).toMatchObject({
      engine: "unified",
      args: [
        "scripts/ratchets/run-ratchets.mjs",
        "--prune",
        "--base",
        "oldwinter/main",
      ],
    });
  });

  it("isolates contracts/ into its own bucket so contracts/vitest.config.ts never hijacks root scripts/ tests (B1)", () => {
    const root = makeTempDir("preflight-contracts-split-");
    writeText(path.join(root, "vitest.config.ts"), "export default {};\n");
    writeText(
      path.join(root, "contracts/vitest.config.ts"),
      "export default {};\n",
    );
    writeText(
      path.join(root, "contracts/tests/wire.contract.test.ts"),
      "export {};\n",
    );
    writeText(
      path.join(root, "scripts/preflight-changed.mjs"),
      "export const ok = true;\n",
    );
    writeText(
      path.join(root, "scripts/preflight-changed.test.ts"),
      "export {};\n",
    );

    const plan = computePreflightPlan({
      rootDir: root,
      changedFiles: [
        "contracts/vitest.config.ts",
        "contracts/tests/wire.contract.test.ts",
        "scripts/preflight-changed.mjs",
        "scripts/preflight-changed.test.ts",
      ],
      baseRef: "oldwinter/main",
      mergeBase: "1234567890abcdef",
      workspace: {},
      workers: { workers: 2, source: "default", isCi: false },
    });

    expect(plan.jsTargets.map((t) => t.directory)).toEqual([".", "contracts"]);

    const rootBucket = plan.jsTargets.find((t) => t.directory === ".")!;
    expect(rootBucket.vitestConfig).toBe("vitest.config.ts");
    expect(rootBucket.vitestDir).toBe("scripts");
    expect(rootBucket.directTestFiles).toEqual([
      "scripts/preflight-changed.test.ts",
    ]);

    const contractsBucket = plan.jsTargets.find(
      (t) => t.directory === "contracts",
    )!;
    expect(contractsBucket.vitestConfig).toBe("contracts/vitest.config.ts");
    expect(contractsBucket.vitestCwd).toBe(".");
    expect(contractsBucket.vitestDir).toBeNull();
    expect(contractsBucket.directTestFiles).toEqual([
      "contracts/tests/wire.contract.test.ts",
    ]);

    const steps = buildExecutionSteps(plan, { rootDir: root, baseEnv: {} });
    const rootVitest = steps.find((s) => s.id === "vitest:.:1")!;
    const contractsVitest = steps.find((s) => s.id === "vitest:contracts:1")!;
    expect(rootVitest.args).toContain("vitest.config.ts");
    expect(rootVitest.args).toContain("--dir");
    expect(rootVitest.args).toContain("scripts");
    expect(contractsVitest.args).toContain("contracts/vitest.config.ts");
    expect(contractsVitest.args).not.toContain("--dir");
  });
});

describe("cross-worktree preflight queue lock", () => {
  it("acquires, blocks a second contender until released, and releases cleanly", async () => {
    const dir = makeTempDir("preflight-lock-");
    const lockDir = path.join(dir, "linger-preflight.lock");
    let clock = 1_000_000;

    const first = await acquirePreflightLock({
      lockDir,
      rootDir: dir,
      now: () => clock,
      isAlive: () => true,
    });
    expect(fs.existsSync(path.join(lockDir, LOCK_OWNER_FILE))).toBe(true);
    expect(first.reclaimedStale).toBe(false);

    let waitNotified = false;
    const second = await acquirePreflightLock({
      lockDir,
      rootDir: dir,
      now: () => clock,
      timeoutMs: 5_000,
      pollIntervalMs: 100,
      isAlive: () => true,
      onWait: () => {
        waitNotified = true;
      },
      sleep: async (ms: number) => {
        clock += ms;
        first.release();
      },
    });

    expect(waitNotified).toBe(true);
    expect(second.waitedMs).toBe(100);
    expect(second.reclaimedStale).toBe(false);
    expect(second.release()).toBe(true);
    expect(fs.existsSync(lockDir)).toBe(false);
  });

  it("reclaims stale locks from expired leases, dead PIDs, or orphaned lock dirs", async () => {
    const dir = makeTempDir("preflight-lock-stale-");
    const lockDir = path.join(dir, "linger-preflight.lock");

    // Case 1: Expired lease.
    fs.mkdirSync(lockDir, { recursive: true });
    writeText(
      path.join(lockDir, LOCK_OWNER_FILE),
      JSON.stringify({
        pid: 4242,
        host: os.hostname(),
        worktree: "/old/worktree",
        token: "expired-token",
        acquiredAtMs: 1_000,
        expiresAtMs: 2_000,
      }),
    );

    const afterExpired = await acquirePreflightLock({
      lockDir,
      rootDir: dir,
      now: () => 5_000,
      staleMs: 1_000,
      isAlive: () => true,
    });
    expect(afterExpired.reclaimedStale).toBe(true);
    afterExpired.release();

    // Case 2: Dead same-host PID even before lease expires.
    fs.mkdirSync(lockDir, { recursive: true });
    writeText(
      path.join(lockDir, LOCK_OWNER_FILE),
      JSON.stringify({
        pid: 987654,
        host: os.hostname(),
        worktree: "/crashed/worktree",
        token: "dead-pid-token",
        acquiredAtMs: 10_000,
        expiresAtMs: 999_999,
      }),
    );

    const afterDeadPid = await acquirePreflightLock({
      lockDir,
      rootDir: dir,
      now: () => 10_100,
      staleMs: 60_000,
      isAlive: (pid: number) => pid !== 987654,
    });
    expect(afterDeadPid.reclaimedStale).toBe(true);
    // Old handle with mismatched token cannot delete the new owner's lock.
    expect(
      releasePreflightLock({
        lockDir,
        token: "dead-pid-token",
        released: false,
      }),
    ).toBe(false);
    expect(fs.existsSync(lockDir)).toBe(true);
    expect(afterDeadPid.release()).toBe(true);
    expect(fs.existsSync(lockDir)).toBe(false);

    // Case 3: Missing owner.json past grace window.
    fs.mkdirSync(lockDir, { recursive: true });
    const oldTime = new Date(Date.now() - 20_000);
    fs.utimesSync(lockDir, oldTime, oldTime);

    const afterOrphan = await acquirePreflightLock({
      lockDir,
      rootDir: dir,
      missingOwnerGraceMs: 1_000,
      isAlive: () => true,
    });
    expect(afterOrphan.reclaimedStale).toBe(true);
    afterOrphan.release();
  });

  it("prevents TOCTOU live-lock hijacking during stale reclaim and null-owner release (B2)", async () => {
    const dir = makeTempDir("preflight-lock-toctou-");
    const lockDir = path.join(dir, "linger-preflight.lock");

    // Repro 1: Process C observed stale token T_dead, paused, and Process B
    // acquired a fresh live lock with T_live before C entered reclaimStaleLockDir.
    const liveB = await acquirePreflightLock({
      lockDir,
      rootDir: dir,
      isAlive: () => true,
    });
    const staleReclaimResult = reclaimStaleLockDir(lockDir, "T_dead");
    expect(staleReclaimResult).toBe(false);
    expect(fs.existsSync(path.join(lockDir, LOCK_OWNER_FILE))).toBe(true);
    const ownerAfter = JSON.parse(
      fs.readFileSync(path.join(lockDir, LOCK_OWNER_FILE), "utf8"),
    ) as { token: string };
    expect(ownerAfter.token).toBe(liveB.token);
    expect(liveB.release()).toBe(true);
    expect(fs.existsSync(lockDir)).toBe(false);

    // Repro 2: Process B just called mkdirSync(lockDir) and has not finished
    // writing owner.json yet (current === null). Neither a stale reclaimer nor
    // an expired handle's releasePreflightLock may delete B's new lockDir.
    fs.mkdirSync(lockDir);
    const nowMs = Date.now();
    expect(
      reclaimStaleLockDir(lockDir, "T_dead", {
        nowMs,
        missingOwnerGraceMs: 5_000,
      }),
    ).toBe(false);
    expect(
      reclaimStaleLockDir(lockDir, null, {
        nowMs,
        missingOwnerGraceMs: 5_000,
      }),
    ).toBe(false);
    expect(
      releasePreflightLock({
        lockDir,
        token: "T_dead",
        released: false,
      }),
    ).toBe(false);
    expect(fs.existsSync(lockDir)).toBe(true);
    fs.rmSync(lockDir, { recursive: true, force: true });

    // Repro 3: Active .reclaim mutex blocks concurrent reclaimers, while a
    // stale .reclaim mutex past reclaimLockStaleMs is recovered cleanly.
    fs.mkdirSync(lockDir);
    writeText(
      path.join(lockDir, LOCK_OWNER_FILE),
      JSON.stringify({ token: "T_stale_target", pid: 1, host: os.hostname() }),
    );
    const reclaimMutex = `${lockDir}.reclaim`;
    fs.mkdirSync(reclaimMutex);
    expect(
      reclaimStaleLockDir(lockDir, "T_stale_target", {
        nowMs: Date.now(),
        reclaimLockStaleMs: 10_000,
      }),
    ).toBe(false);
    expect(fs.existsSync(lockDir)).toBe(true);

    const oldMutexTime = new Date(Date.now() - 30_000);
    fs.utimesSync(reclaimMutex, oldMutexTime, oldMutexTime);
    expect(
      reclaimStaleLockDir(lockDir, "T_stale_target", {
        nowMs: Date.now(),
        reclaimLockStaleMs: 1_000,
      }),
    ).toBe(true);
    expect(fs.existsSync(lockDir)).toBe(false);
    expect(fs.existsSync(reclaimMutex)).toBe(false);
  });

  it("times out cleanly when an active lock holder does not release", async () => {
    const dir = makeTempDir("preflight-lock-timeout-");
    const lockDir = path.join(dir, "linger-preflight.lock");
    let clock = 50_000;

    const holder = await acquirePreflightLock({
      lockDir,
      rootDir: dir,
      now: () => clock,
      staleMs: 60_000,
      isAlive: () => true,
    });

    await expect(
      acquirePreflightLock({
        lockDir,
        rootDir: dir,
        now: () => clock,
        timeoutMs: 500,
        staleMs: 60_000,
        pollIntervalMs: 250,
        isAlive: () => true,
        sleep: async (ms: number) => {
          clock += ms;
        },
      }),
    ).rejects.toThrow(/Timed out after 500ms.*--no-lock/);

    holder.release();
  });

  it("resolves the same shared lock directory across sibling git worktrees", () => {
    const parent = makeTempDir("preflight-wt-");
    const mainRepo = path.join(parent, "main-repo");
    const linkedWt = path.join(parent, "linked-wt");
    fs.mkdirSync(mainRepo, { recursive: true });
    runGit(mainRepo, ["init", "-q", "-b", "main"]);
    writeText(path.join(mainRepo, "README.md"), "# test\n");
    runGit(mainRepo, ["add", "."]);
    runGit(mainRepo, ["commit", "-q", "-m", "chore: init"]);
    runGit(mainRepo, ["worktree", "add", "-q", "-b", "wt-branch", linkedWt]);

    const mainLock = fs.realpathSync(
      path.dirname(resolveDefaultLockDir(mainRepo)),
    );
    const wtLock = fs.realpathSync(
      path.dirname(resolveDefaultLockDir(linkedWt)),
    );
    expect(wtLock).toBe(mainLock);
    expect(path.basename(resolveDefaultLockDir(linkedWt))).toBe(
      "linger-preflight.lock",
    );
  });
});

describe("execution orchestration and CLI preview", () => {
  it("builds chunked steps with local worker caps and releases lock even on failure", async () => {
    const root = makeTempDir("preflight-exec-");
    const lockDir = path.join(root, "test.lock");
    writeText(
      path.join(root, "scripts/ratchets/run-ratchets.mjs"),
      "// stub\n",
    );
    writeText(
      path.join(root, "apps/web/package.json"),
      '{"name":"@linger/web","scripts":{"typecheck":"tsc --noEmit"}}\n',
    );
    writeText(
      path.join(root, "apps/web/vitest.config.ts"),
      "export default {};\n",
    );
    writeText(
      path.join(root, "apps/web/src/card.tsx"),
      "export const x = 1;\n",
    );
    writeText(path.join(root, "apps/teamhub/go.mod"), "module teamhub\n");
    writeText(
      path.join(root, "apps/teamhub/internal/app/foo.go"),
      "package app\n",
    );

    const plan = computePreflightPlan({
      rootDir: root,
      changedFiles: [
        "apps/web/src/card.tsx",
        "apps/teamhub/internal/app/foo.go",
      ],
      baseRef: "oldwinter/main",
      mergeBase: "abcdef123456",
      workspace: { "@linger/web": { directory: "apps/web", dependencies: [] } },
      workers: { workers: 2, source: "default", isCi: false },
    });

    const steps = buildExecutionSteps(plan, { rootDir: root, baseEnv: {} });
    const ids = steps.map((s) => s.id);
    expect(ids).toEqual([
      "gate:envInventory",
      "gate:ratchets",
      "lint:apps/web:1",
      "typecheck:apps/web",
      "vitest:apps/web:1",
      "go:apps/teamhub:1",
    ]);

    const lintWebStep = steps.find((s) => s.id === "lint:apps/web:1")!;
    expect(lintWebStep.env.NODE_OPTIONS).toContain(
      `--max-old-space-size=${WEB_ESLINT_MAX_OLD_SPACE_SIZE_MB}`,
    );

    // Preserves caller-supplied --max-old-space-size without duplicating (N7).
    const stepsWithCallerHeap = buildExecutionSteps(plan, {
      rootDir: root,
      baseEnv: { NODE_OPTIONS: "--trace-warnings --max-old-space-size=8192" },
    });
    const lintWebCallerHeap = stepsWithCallerHeap.find(
      (s) => s.id === "lint:apps/web:1",
    )!;
    expect(lintWebCallerHeap.env.NODE_OPTIONS).toBe(
      "--trace-warnings --max-old-space-size=8192",
    );

    const vitestStep = steps.find((s) => s.id === "vitest:apps/web:1")!;
    expect(vitestStep.args).toContain("related");
    expect(vitestStep.args).toContain("--maxWorkers=2");
    expect(vitestStep.env.LINGER_LOCAL_MAX_WORKERS).toBe("2");
    expect(vitestStep.env.NODE_OPTIONS).toContain(
      "--no-experimental-webstorage",
    );
    expect(vitestStep.env.NODE_OPTIONS).not.toContain("--max-old-space-size");

    const goStep = steps.find((s) => s.id === "go:apps/teamhub:1")!;
    expect(goStep.command).toBe("go");
    expect(goStep.args).toEqual([
      "test",
      "-trimpath",
      "-count=1",
      "-p",
      "2",
      "./internal/app",
    ]);
    expect(goStep.env.CGO_ENABLED).toBe("0");
    expect(goStep.env.GOMAXPROCS).toBe("2");

    const ranIds: string[] = [];
    const result = await executePreflightPlan(plan, {
      rootDir: root,
      lockDir,
      quiet: true,
      logStderr: () => {},
      runStep: (step: { id: string }) => {
        ranIds.push(step.id);
        expect(fs.existsSync(lockDir)).toBe(true);
        if (step.id === "lint:apps/web:1") {
          return { ok: false, exitCode: 1, durationMs: 5 };
        }
        return { ok: true, exitCode: 0, durationMs: 5 };
      },
    });

    expect(result.ok).toBe(false);
    expect(ranIds).toEqual([
      "gate:envInventory",
      "gate:ratchets",
      "lint:apps/web:1",
    ]);
    expect(fs.existsSync(lockDir)).toBe(false);
  });

  it("auto-detects oldwinter/main -> origin/main -> main and emits fast --targets --json preview", () => {
    const repo = makeTempDir("preflight-cli-");
    runGit(repo, ["init", "-q", "-b", "main"]);
    writeText(
      path.join(repo, "pnpm-workspace.yaml"),
      "packages:\n  - apps/*\n",
    );
    writeText(
      path.join(repo, "package.json"),
      '{"name":"fixture","private":true}\n',
    );
    writeText(path.join(repo, "vitest.config.ts"), "export default {};\n");
    writeText(
      path.join(repo, "apps/web/package.json"),
      '{"name":"@linger/web","scripts":{"typecheck":"tsc"}}\n',
    );
    writeText(
      path.join(repo, "apps/web/vitest.config.ts"),
      "export default {};\n",
    );
    writeText(path.join(repo, "apps/teamhub/go.mod"), "module teamhub\n");
    runGit(repo, ["add", "."]);
    runGit(repo, ["commit", "-q", "-m", "chore: base"]);
    const baseSha = runGit(repo, ["rev-parse", "HEAD"]).trim();
    runGit(repo, ["update-ref", "refs/remotes/oldwinter/main", baseSha]);
    runGit(repo, ["checkout", "-q", "-b", "feat/demo"]);

    // Committed edit + unstaged edit + untracked file.
    writeText(
      path.join(repo, "apps/web/src/panel.tsx"),
      "export const Panel = () => null;\n",
    );
    writeText(path.join(repo, "apps/web/src/panel.test.tsx"), "export {};\n");
    runGit(repo, [
      "add",
      "apps/web/src/panel.tsx",
      "apps/web/src/panel.test.tsx",
    ]);
    runGit(repo, ["commit", "-q", "-m", "feat: add panel"]);

    writeText(
      path.join(repo, "apps/teamhub/internal/ping/ping.go"),
      "package ping\n",
    );
    writeText(path.join(repo, "docs/guide.md"), "# Guide\n");

    const resolved = resolveBaseRef(repo);
    expect(resolved.baseRef).toBe("oldwinter/main");
    expect(resolved.autoDetected).toBe(true);

    const collected = collectChangedFiles(repo);
    expect(collected.files).toEqual([
      "apps/teamhub/internal/ping/ping.go",
      "apps/web/src/panel.test.tsx",
      "apps/web/src/panel.tsx",
      "docs/guide.md",
    ]);

    const jsonOut = execFileSync(
      process.execPath,
      [PREFLIGHT_CLI, "--targets", "--json", "--root", repo],
      {
        encoding: "utf8",
        windowsHide: true,
        env: { ...process.env, CI: "", LINGER_LOCAL_MAX_WORKERS: "1" },
      },
    );
    const parsed = JSON.parse(jsonOut) as ReturnType<
      typeof computePreflightPlan
    >;
    expect(parsed.baseRef).toBe("oldwinter/main");
    expect(parsed.workers).toEqual({ workers: 1, source: "env", isCi: false });
    expect(parsed.jsTargets).toHaveLength(1);
    expect(parsed.jsTargets[0]?.name).toBe("@linger/web");
    expect(parsed.jsTargets[0]?.directTestFiles).toEqual([
      "apps/web/src/panel.test.tsx",
    ]);
    expect(parsed.goTargets).toEqual([
      expect.objectContaining({
        moduleDir: "apps/teamhub",
        packages: ["./internal/ping"],
      }),
    ]);
    expect(parsed.gates.docLinks.run).toBe(true);

    const human = formatTargetsReport(parsed);
    expect(human).toContain("Preflight Target Plan (base: oldwinter/main");
    expect(human).toContain("@linger/web (apps/web)");
    expect(human).toContain("./internal/ping");
    expect(human).toContain("apps/web/src/panel.test.tsx");
  });

  it("validates CLI arguments cleanly", () => {
    expect(
      parseCliArgs(["--targets", "--json", "--max-workers", "2"]),
    ).toMatchObject({
      targets: true,
      json: true,
      maxWorkers: 2,
    });
    expect(parseCliArgs(["--ratchets-only"])).toMatchObject({
      ratchetsOnly: true,
      ratchetsPrune: false,
    });
    expect(parseCliArgs(["--ratchets-prune"])).toMatchObject({
      ratchetsOnly: false,
      ratchetsPrune: true,
    });
    expect(() => parseCliArgs(["--ratchets-only", "--ratchets-prune"])).toThrow(
      /at most one/,
    );
    expect(() => parseCliArgs(["--max-workers", "0"])).toThrow(
      /positive integer/,
    );
    expect(() =>
      parseCliArgs(["--max-workers", "9999999999999999999999999"]),
    ).toThrow(/MAX_SAFE_INTEGER/);
    expect(() => parseCliArgs(["--bogus-flag"])).toThrow(/Unknown argument/);
  });
});
