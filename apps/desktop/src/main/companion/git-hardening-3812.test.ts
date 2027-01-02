import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs, {
  chmodSync,
  cpSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { afterEach, describe, expect, it, vi } from "vitest";

import { HerdrCoreLocalBridge } from "../herdr-core/local-bridge.js";
import { HerdrCoreUxV3Service } from "../herdr-core/ux-v3.js";
import {
  assertSafeUxV3GitControlFiles,
  resolveSafeUxV3GitDirs,
} from "../herdr-core/ux-v3-git-guard.js";
import { HerdrCoreWorktreeService } from "../herdr-core/worktree-service.js";
import { CompanionGateway } from "./gateway.js";
import {
  createGitHardeningSession,
  probeDynamicGitConfigOverrides,
  runHardenedGit,
  runHardenedGitWithStderr,
  validateRepoDotGitBoundary,
} from "./git-hardening.js";
import { validateRepoLocalConfigFiles } from "./git-hardening-includes.js";
import {
  MAX_WORKSPACE_NESTED_DOT_GIT,
  NESTED_DOT_GIT_REJECTED_MESSAGE,
  validateWorkspaceGitControlFiles,
} from "./git-hardening-metadata.js";
import { ensureHostId, PairingManager } from "./pairing.js";
import {
  inspectWorkspaceGit,
  summarizeWorkspace,
  type ResolvedWorkspaceRoot,
} from "./workspace-inspector.js";

function runSetupGit(cwd: string, args: readonly string[]): string {
  return execFileSync(
    "git",
    ["-c", "gc.auto=0", "-c", "maintenance.auto=false", ...args],
    {
      cwd,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Tester",
        GIT_AUTHOR_EMAIL: "tester@linger.dev",
        GIT_COMMITTER_NAME: "Tester",
        GIT_COMMITTER_EMAIL: "tester@linger.dev",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
      },
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
}

function initRepo(
  baseDir: string,
  name: string,
  files: Readonly<Record<string, string>> = { "README.md": "hello\n" },
  defaultBranch = "main",
): string {
  const repoDir = path.join(baseDir, name);
  mkdirSync(repoDir, { recursive: true });
  runSetupGit(repoDir, ["init", "-b", defaultBranch]);
  runSetupGit(repoDir, ["config", "commit.gpgsign", "false"]);
  for (const [relPath, content] of Object.entries(files)) {
    const absPath = path.join(repoDir, relPath);
    mkdirSync(path.dirname(absPath), { recursive: true });
    writeFileSync(absPath, content, "utf8");
    runSetupGit(repoDir, ["add", "--", relPath]);
  }
  runSetupGit(repoDir, ["commit", "-m", "feat: seed"]);
  return realpathSync.native(repoDir);
}

function makeWs(repoDir: string, id: string): ResolvedWorkspaceRoot {
  const rootReal = realpathSync.native(repoDir);
  return {
    id,
    name: path.basename(rootReal),
    rootReal,
    rootBasename: path.basename(rootReal),
    source: "configured",
  };
}

function tryMkfifo(fifoPath: string): boolean {
  if (process.platform === "win32") return false;
  try {
    execFileSync("mkfifo", [fifoPath]);
    return true;
  } catch {
    return false;
  }
}

const REAL_GIT_BIN =
  process.platform === "win32"
    ? "git"
    : execFileSync("which", ["git"], { encoding: "utf8" }).trim();

const silentLog = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

const unsafe403 = { ok: false, status: 403, code: "UNSAFE_GIT_CONFIG" };

describe("Issue #3812: P1 Untracked Nested .git/.GIT Confinement, P2-Obs-1 Module Info Hardlink Format Validation, and P3-Obs-2 Sibling config.worktree Parity", () => {
  const cleanups: (() => Promise<void> | void)[] = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn();
    }
  });

  function makeTempDir(prefix = "linger-3812-"): string {
    const dir = realpathSync.native(
      mkdtempSync(path.join(os.tmpdir(), prefix)),
    );
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
  }

  function createPosixGitSpawnShim(baseDir: string, name: string) {
    if (process.platform === "win32") return undefined;
    const shimDir = path.join(
      baseDir,
      `shim-${name}-${crypto.randomBytes(3).toString("hex")}`,
    );
    const logFile = path.join(shimDir, "spawns.log");
    mkdirSync(shimDir, { recursive: true });
    const script = [
      "#!/bin/sh",
      `printf '%s\\n' "$*" >> "${logFile}"`,
      `exec "${REAL_GIT_BIN}" "$@"`,
    ].join("\n");
    const shimBin = path.join(shimDir, "git");
    writeFileSync(shimBin, `${script}\n`, "utf8");
    chmodSync(shimBin, 0o755);
    return {
      env: {
        ...process.env,
        PATH: `${shimDir}:${process.env.PATH ?? ""}`,
      },
      readSpawns: (): string[] =>
        existsSync(logFile)
          ? readFileSync(logFile, "utf8").split("\n").filter(Boolean)
          : [],
    };
  }

  async function assertBlockedNestedFastZeroSpawns(
    baseDir: string,
    repoDir: string,
    label: string,
    options?: {
      readonly expectUniformNestedReason?: boolean;
      readonly maxMs?: number;
      readonly secretToken?: string;
    },
  ): Promise<string> {
    const shim = createPosixGitSpawnShim(baseDir, label);
    const budgetMs = options?.maxMs ?? 1_000;

    const tBoundary = Date.now();
    const boundary = await validateRepoDotGitBoundary(repoDir);
    const boundaryMs = Date.now() - tBoundary;
    expect(boundary.ok, `${label}: boundary must fail`).toBe(false);
    // ratchet-ok: proves non-blocking lstat/O_NONBLOCK rejects before 5s-10.6s git FIFO hang
    expect(boundaryMs, `${label}: boundary < ${budgetMs}ms`).toBeLessThan(
      budgetMs,
    );
    const reason = boundary.ok ? "" : boundary.reason;
    if (options?.expectUniformNestedReason !== false) {
      expect(reason, `${label}: uniform nested reason`).toBe(
        NESTED_DOT_GIT_REJECTED_MESSAGE,
      );
    }

    const session = createGitHardeningSession();
    const probe = await probeDynamicGitConfigOverrides(repoDir, {
      env: shim?.env,
      probeSession: session,
    });
    expect(probe.ok, `${label}: probe must fail`).toBe(false);
    expect(session.probeSpawns, `${label}: 0 probe spawns`).toBe(0);

    const tRun = Date.now();
    const runRes = await runHardenedGit(repoDir, ["status", "--porcelain=v2"], {
      timeoutMs: 3_000,
      maxBuffer: 64 * 1024,
      env: shim?.env,
    });
    const runMs = Date.now() - tRun;
    expect(runRes.ok, `${label}: runHardenedGit`).toBe(false);
    if (!runRes.ok) {
      expect(runRes.blocked, `${label}: runHardenedGit blocked`).toBe(true);
    }
    // ratchet-ok: proves non-blocking precheck rejects before 5s-10.6s git FIFO hang
    expect(runMs, `${label}: runHardenedGit < ${budgetMs}ms`).toBeLessThan(
      budgetMs,
    );

    const stderrRes = await runHardenedGitWithStderr(
      repoDir,
      ["status", "--porcelain=v2"],
      { timeoutMs: 3_000, maxBuffer: 64 * 1024, env: shim?.env },
    );
    expect(stderrRes.ok, `${label}: runHardenedGitWithStderr`).toBe(false);
    if (!stderrRes.ok) {
      expect(stderrRes.blocked, `${label}: stderrRes blocked`).toBe(true);
    }

    const insp = await inspectWorkspaceGit(makeWs(repoDir, `ws_${label}`), {
      env: shim?.env,
    });
    expect(insp, `${label}: inspectWorkspaceGit 403`).toMatchObject(unsafe403);
    if (options?.secretToken) {
      expect(JSON.stringify(insp)).not.toContain(options.secretToken);
      expect(JSON.stringify(boundary)).not.toContain(options.secretToken);
    }

    await expect(
      assertSafeUxV3GitControlFiles(repoDir),
      `${label}: assertSafeUxV3GitControlFiles`,
    ).rejects.toThrow();
    await expect(
      resolveSafeUxV3GitDirs(repoDir),
      `${label}: resolveSafeUxV3GitDirs`,
    ).rejects.toThrow();

    expect(shim?.readSpawns() ?? [], `${label}: 0 OS git spawns`).toEqual([]);
    return reason;
  }

  async function startCompanion(baseDir: string, repoDirs: readonly string[]) {
    const gwDir = path.join(
      baseDir,
      `gw-${cleanups.length}-${crypto.randomBytes(3).toString("hex")}`,
    );
    mkdirSync(gwDir, { recursive: true });
    const hostId = ensureHostId(gwDir);

    const upstream = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
    const upstreamPort = await new Promise<number>((resolve, reject) => {
      upstream.once("error", reject);
      upstream.listen(0, "127.0.0.1", () =>
        resolve((upstream.address() as AddressInfo).port),
      );
    });
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          upstream.close(() => resolve());
          upstream.closeAllConnections();
        }),
    );

    const gwRef: { current?: CompanionGateway } = {};
    const pairing = new PairingManager({
      directory: gwDir,
      hostId,
      getHostName: () => "Host3812",
      getTlsFingerprint: () => "",
      getTenantId: () => "tenant_3812",
      mintDeviceSession: async () => ({
        sessionCookie: "sess_3812",
        sessionMode: "dedicated",
        tenantId: "tenant_3812",
      }),
      onDeviceRevoked: (id) => gwRef.current?.revokeDeviceConnections(id),
      log: silentLog,
    });
    const gateway = new CompanionGateway({
      bindHost: "127.0.0.1",
      port: 0,
      tls: false,
      pairing,
      hostId,
      getHostName: () => "Host3812",
      desktopVersion: "0.18.0",
      hostname: "host-3812.local",
      getAddresses: () => ({
        lan: ["127.0.0.1"],
        tailscale: [],
        allIps: ["127.0.0.1"],
      }),
      getTeamHubBaseUrl: () => `http://127.0.0.1:${upstreamPort}`,
      getDocumentRuntimeUrl: () => `http://127.0.0.1:${upstreamPort}`,
      getStatusSnapshot: () => ({
        computer_id: "comp_3812",
        daemon_connection: "online",
        runtime_state: "ready",
        active_operations: 0,
        prevent_sleep: false,
        local_server_phase: "ready",
        local_models_degraded: false,
        server_url_mode: "local",
      }),
      getWorkspaceRoots: () =>
        repoDirs.map((repoPath, idx) => ({
          path: repoPath,
          name: `WS3812_${idx}`,
        })),
      log: silentLog,
    });
    gwRef.current = gateway;
    const port = await gateway.start();
    cleanups.push(() => gateway.stop());

    const win = pairing.openPairingWindow();
    const pairRes = await fetch(`http://127.0.0.1:${port}/companion/v1/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        code: win.pair_secret,
        device_name: "Phone",
        platform: "ios",
        app_version: "1.0.0",
      }),
    });
    expect(pairRes.status).toBe(200);
    const { token } = (await pairRes.json()) as { token: string };
    return { port, token };
  }

  async function startHerdrBridge(
    baseDir: string,
    env?: Readonly<Record<string, string | undefined>>,
  ) {
    const stateDir = path.join(
      baseDir,
      `herdr-state-${cleanups.length}-${crypto.randomBytes(3).toString("hex")}`,
    );
    mkdirSync(stateDir, { recursive: true });
    const service = new HerdrCoreWorktreeService({
      stateDir,
      env,
      detectPr: async () => null,
    });
    const bridge = new HerdrCoreLocalBridge({
      worktreeService: service,
      uxStateDir: stateDir,
      uxHomeDir: stateDir,
    });
    const port = await bridge.start();
    cleanups.push(() => bridge.stop());
    const headers = { Authorization: `Bearer ${bridge.token()}` };
    return { stateDir, service, bridge, port, headers };
  }

  it("Group 1: blocks untracked sub/.git, deep a/b/sub/.git, and case-variant sub/.GIT outside gitdir pointers with uniform oracle-free rejection and 0 git spawns", async () => {
    const baseDir = makeTempDir("linger-3812-oracle-");
    const outsideGitRepo = initRepo(
      baseDir,
      "outside-secret-repo",
      { "secret.txt": "OUTSIDE_SECRET_3812\n" },
      "secret-branch-3812",
    );
    const outsidePlainDir = path.join(baseDir, "outside-plain-dir");
    mkdirSync(outsidePlainDir, { recursive: true });
    writeFileSync(path.join(outsidePlainDir, "note.txt"), "plain\n");
    const outsideMissing = path.join(baseDir, "outside-does-not-exist-3812");

    const cases = [
      {
        label: "sub_is_git",
        rel: ["sub", ".git"],
        target: path.join(outsideGitRepo, ".git"),
      },
      {
        label: "sub_not_git",
        rel: ["sub", ".git"],
        target: outsidePlainDir,
      },
      {
        label: "sub_missing",
        rel: ["sub", ".git"],
        target: outsideMissing,
      },
      {
        label: "deep_nested_is_git",
        rel: ["a", "b", "sub", ".git"],
        target: path.join(outsideGitRepo, ".git"),
      },
      {
        label: "relative_escape_is_git",
        rel: ["a", "b", "sub", ".git"],
        target: "../../../../outside-secret-repo/.git",
      },
      {
        label: "relative_escape_not_git",
        rel: ["a", "b", "sub", ".git"],
        target: "../../../../outside-plain-dir",
      },
      {
        label: "relative_escape_missing",
        rel: ["a", "b", "sub", ".git"],
        target: "../../../../outside-does-not-exist-3812",
      },
      {
        label: "case_variant_dotGIT",
        rel: ["sub", ".GIT"],
        target: path.join(outsideGitRepo, ".git"),
      },
      {
        label: "case_variant_dotGit_mixed",
        rel: ["nested", ".Git"],
        target: outsideMissing,
      },
    ];

    const reasons = new Set<string>();
    const inspMessages = new Set<string>();
    for (const c of cases) {
      const repo = initRepo(baseDir, `repo-${c.label}`);
      const dotGitPath = path.join(repo, ...c.rel);
      mkdirSync(path.dirname(dotGitPath), { recursive: true });
      writeFileSync(dotGitPath, `gitdir: ${c.target}\n`, "utf8");

      const reason = await assertBlockedNestedFastZeroSpawns(
        baseDir,
        repo,
        c.label,
        { secretToken: "OUTSIDE_SECRET_3812" },
      );
      reasons.add(reason);

      const insp = await inspectWorkspaceGit(makeWs(repo, `ws_${c.label}`), {});
      expect(insp).toMatchObject(unsafe403);
      if (!insp.ok) inspMessages.add(insp.message);

      // Direct standalone validateWorkspaceGitControlFiles also fails closed.
      const standalone = await validateWorkspaceGitControlFiles(repo);
      expect(standalone.ok, `${c.label}: standalone control scan`).toBe(false);
    }

    // Zero host repo existence oracle: outside-git, outside-plain, outside-missing share 1 identical message.
    expect([...reasons]).toEqual([NESTED_DOT_GIT_REJECTED_MESSAGE]);
    expect([...inspMessages]).toEqual([NESTED_DOT_GIT_REJECTED_MESSAGE]);
  });

  it("Group 2: blocks nested .git/.GIT symlinks, hardlinks, FIFOs, nested HEAD/commondir FIFOs, and hostile nested .git/config in < 200ms with 0 git spawns", async () => {
    const baseDir = makeTempDir("linger-3812-special-");
    const outsideRepo = initRepo(baseDir, "outside-target-repo");
    const outsideFifoDir = path.join(baseDir, "outside-fifo-dir");
    mkdirSync(outsideFifoDir, { recursive: true });
    const hasFifo = tryMkfifo(path.join(outsideFifoDir, "HEAD"));

    // 1. Hardlink nested sub/.git (nlink === 2) -> rejected fail-closed.
    const outsidePtrFile = path.join(baseDir, "outside-gitdir.txt");
    writeFileSync(outsidePtrFile, "gitdir: ../custom-gd\n", "utf8");
    const hlRepo = initRepo(baseDir, "repo-nested-hardlink");
    mkdirSync(path.join(hlRepo, "sub"), { recursive: true });
    linkSync(outsidePtrFile, path.join(hlRepo, "sub", ".git"));
    expect(
      lstatSync(path.join(hlRepo, "sub", ".git"), { bigint: true }).nlink,
    ).toBeGreaterThanOrEqual(2n);
    await assertBlockedNestedFastZeroSpawns(
      baseDir,
      hlRepo,
      "nested_dotgit_hardlink",
    );

    if (process.platform !== "win32") {
      // 2. Symlink sub/.git -> outside-repo/.git
      const symOutside = initRepo(baseDir, "repo-sym-outside");
      mkdirSync(path.join(symOutside, "sub"), { recursive: true });
      symlinkSync(
        path.join(outsideRepo, ".git"),
        path.join(symOutside, "sub", ".git"),
      );
      await assertBlockedNestedFastZeroSpawns(
        baseDir,
        symOutside,
        "nested_sym_outside_repo",
      );

      // 3. Symlink sub/.git -> outside-fifo-dir
      const symFifo = initRepo(baseDir, "repo-sym-fifo");
      mkdirSync(path.join(symFifo, "sub"), { recursive: true });
      symlinkSync(outsideFifoDir, path.join(symFifo, "sub", ".git"));
      await assertBlockedNestedFastZeroSpawns(
        baseDir,
        symFifo,
        "nested_sym_outside_fifo",
      );

      // 4. Case-variant symlink sub/.GIT -> outside-repo/.git
      const symCase = initRepo(baseDir, "repo-sym-case");
      mkdirSync(path.join(symCase, "sub"), { recursive: true });
      symlinkSync(
        path.join(outsideRepo, ".git"),
        path.join(symCase, "sub", ".GIT"),
      );
      await assertBlockedNestedFastZeroSpawns(
        baseDir,
        symCase,
        "nested_sym_case_dotGIT",
      );

      if (hasFifo) {
        // 5. Nested .git itself as a FIFO
        const fifoDotGit = initRepo(baseDir, "repo-fifo-dotgit");
        mkdirSync(path.join(fifoDotGit, "sub"), { recursive: true });
        expect(tryMkfifo(path.join(fifoDotGit, "sub", ".git"))).toBe(true);
        await assertBlockedNestedFastZeroSpawns(
          baseDir,
          fifoDotGit,
          "nested_dotgit_is_fifo",
        );

        // 6. Case-variant deep a/b/sub/.GIT itself as a FIFO
        const fifoDeepCase = initRepo(baseDir, "repo-fifo-deep-case");
        mkdirSync(path.join(fifoDeepCase, "a", "b", "sub"), {
          recursive: true,
        });
        expect(
          tryMkfifo(path.join(fifoDeepCase, "a", "b", "sub", ".GIT")),
        ).toBe(true);
        await assertBlockedNestedFastZeroSpawns(
          baseDir,
          fifoDeepCase,
          "nested_deep_case_fifo",
        );

        // 7. In-repo nested sub/.git/HEAD FIFO (nested .git/ directory!)
        const inRepoHeadFifo = initRepo(baseDir, "repo-nested-dir-head-fifo");
        const nestedSub = initRepo(inRepoHeadFifo, "sub");
        rmSync(path.join(nestedSub, ".git", "HEAD"), { force: true });
        expect(tryMkfifo(path.join(nestedSub, ".git", "HEAD"))).toBe(true);
        await assertBlockedNestedFastZeroSpawns(
          baseDir,
          inRepoHeadFifo,
          "nested_dir_head_fifo",
        );

        // 8. Outside HEAD FIFO referenced via regular gitdir: pointer
        const outsideHeadFifo = initRepo(baseDir, "repo-outside-head-fifo");
        mkdirSync(path.join(outsideHeadFifo, "sub"), { recursive: true });
        writeFileSync(
          path.join(outsideHeadFifo, "sub", ".git"),
          `gitdir: ${outsideFifoDir}\n`,
          "utf8",
        );
        await assertBlockedNestedFastZeroSpawns(
          baseDir,
          outsideHeadFifo,
          "nested_ptr_outside_head_fifo",
        );

        // 9. Confined gitdir whose commondir is a FIFO (and another whose commondir points to outside FIFO dir)
        const commonFifoSelf = initRepo(baseDir, "repo-nested-commondir-fifo");
        const gdCommonFifo = path.join(commonFifoSelf, "confined-gd");
        cpSync(path.join(outsideRepo, ".git"), gdCommonFifo, {
          recursive: true,
        });
        expect(tryMkfifo(path.join(gdCommonFifo, "commondir"))).toBe(true);
        mkdirSync(path.join(commonFifoSelf, "sub"), { recursive: true });
        writeFileSync(
          path.join(commonFifoSelf, "sub", ".git"),
          "gitdir: ../confined-gd\n",
          "utf8",
        );
        await assertBlockedNestedFastZeroSpawns(
          baseDir,
          commonFifoSelf,
          "nested_commondir_is_fifo",
        );

        const commonOutsideFifo = initRepo(
          baseDir,
          "repo-nested-commondir-outside-fifo",
        );
        const gdCommonOut = path.join(commonOutsideFifo, "confined-gd");
        cpSync(path.join(outsideRepo, ".git"), gdCommonOut, {
          recursive: true,
        });
        writeFileSync(
          path.join(gdCommonOut, "commondir"),
          `${outsideFifoDir}\n`,
          "utf8",
        );
        mkdirSync(path.join(commonOutsideFifo, "sub"), { recursive: true });
        writeFileSync(
          path.join(commonOutsideFifo, "sub", ".git"),
          "gitdir: ../confined-gd\n",
          "utf8",
        );
        await assertBlockedNestedFastZeroSpawns(
          baseDir,
          commonOutsideFifo,
          "nested_commondir_outside_fifo",
        );

        // 10. Nested .git/ directory with unsafe config (extensions.refStorage FIFO URI)
        const badCfgRepo = initRepo(baseDir, "repo-nested-dir-bad-config");
        const badSub = initRepo(badCfgRepo, "sub");
        writeFileSync(
          path.join(badSub, ".git", "config"),
          `\n[core]\n\trepositoryformatversion = 1\n[extensions]\n\trefStorage = files://${outsideFifoDir}\n`,
          { flag: "a" },
        );
        await assertBlockedNestedFastZeroSpawns(
          baseDir,
          badCfgRepo,
          "nested_dir_refstorage_fifo",
        );
      }
    }
  });

  it("Group 3: blocks gitignored nested .git, mutual pointer cycles, chained commondir cycles, and > 256 nested .git cap", async () => {
    const baseDir = makeTempDir("linger-3812-cycles-cap-");
    const outsideRepo = initRepo(baseDir, "outside-cycle-target");

    // 1. Gitignored nested .git MUST NOT be skipped!
    const ignoredRepo = initRepo(baseDir, "repo-gitignored-nested", {
      ".gitignore": "ignored_dir/\n",
      "a.txt": "1\n",
    });
    mkdirSync(path.join(ignoredRepo, "ignored_dir", "sub"), {
      recursive: true,
    });
    writeFileSync(
      path.join(ignoredRepo, "ignored_dir", "sub", ".git"),
      `gitdir: ${path.join(outsideRepo, ".git")}\n`,
      "utf8",
    );
    await assertBlockedNestedFastZeroSpawns(
      baseDir,
      ignoredRepo,
      "gitignored_nested_dotgit",
    );

    // 2. Mutual file-to-file pointer cycle (a/.git -> ../b/.git, b/.git -> ../a/.git)
    const fileCycle = initRepo(baseDir, "repo-file-cycle");
    mkdirSync(path.join(fileCycle, "a"), { recursive: true });
    mkdirSync(path.join(fileCycle, "b"), { recursive: true });
    writeFileSync(path.join(fileCycle, "a", ".git"), "gitdir: ../b/.git\n");
    writeFileSync(path.join(fileCycle, "b", ".git"), "gitdir: ../a/.git\n");
    await assertBlockedNestedFastZeroSpawns(
      baseDir,
      fileCycle,
      "mutual_file_cycle",
    );

    // 3. Mutual worktree-dir pointer cycle (a/.git -> ../b, b/.git -> ../a, both with HEAD)
    const dirCycle = initRepo(baseDir, "repo-dir-cycle");
    mkdirSync(path.join(dirCycle, "a"), { recursive: true });
    mkdirSync(path.join(dirCycle, "b"), { recursive: true });
    writeFileSync(path.join(dirCycle, "a", "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(path.join(dirCycle, "b", "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(path.join(dirCycle, "a", ".git"), "gitdir: ../b\n");
    writeFileSync(path.join(dirCycle, "b", ".git"), "gitdir: ../a\n");
    await assertBlockedNestedFastZeroSpawns(
      baseDir,
      dirCycle,
      "mutual_worktree_dir_cycle",
    );

    // 4. Self-pointing (gitdir: .) and root-pointing (gitdir: ../.git)
    const selfPtr = initRepo(baseDir, "repo-self-ptr");
    mkdirSync(path.join(selfPtr, "sub"), { recursive: true });
    writeFileSync(path.join(selfPtr, "sub", "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(path.join(selfPtr, "sub", ".git"), "gitdir: .\n");
    await assertBlockedNestedFastZeroSpawns(
      baseDir,
      selfPtr,
      "nested_self_ptr",
    );

    const rootPtr = initRepo(baseDir, "repo-root-ptr");
    mkdirSync(path.join(rootPtr, "sub"), { recursive: true });
    writeFileSync(path.join(rootPtr, "sub", ".git"), "gitdir: ../.git\n");
    await assertBlockedNestedFastZeroSpawns(
      baseDir,
      rootPtr,
      "nested_root_dotgit_ptr",
    );

    // 5. Mutual commondir cycle (gd1/commondir -> ../gd2, gd2/commondir -> ../gd1)
    const commCycle = initRepo(baseDir, "repo-commondir-cycle");
    const gd1 = path.join(commCycle, "gd1");
    const gd2 = path.join(commCycle, "gd2");
    cpSync(path.join(outsideRepo, ".git"), gd1, { recursive: true });
    cpSync(path.join(outsideRepo, ".git"), gd2, { recursive: true });
    writeFileSync(path.join(gd1, "commondir"), "../gd2\n");
    writeFileSync(path.join(gd2, "commondir"), "../gd1\n");
    mkdirSync(path.join(commCycle, "sub"), { recursive: true });
    writeFileSync(path.join(commCycle, "sub", ".git"), "gitdir: ../gd1\n");
    await assertBlockedNestedFastZeroSpawns(
      baseDir,
      commCycle,
      "mutual_commondir_cycle",
    );

    // 6. > 256 nested .git cap fails closed fast
    const capRepo = initRepo(baseDir, "repo-nested-cap");
    for (let i = 0; i <= MAX_WORKSPACE_NESTED_DOT_GIT; i += 1) {
      mkdirSync(path.join(capRepo, `n${i}`, ".git"), { recursive: true });
    }
    await assertBlockedNestedFastZeroSpawns(
      baseDir,
      capRepo,
      "nested_cap_257",
      { maxMs: 1_500 },
    );

    // Configurable maxNestedDotGit cap check
    const smallCapRepo = initRepo(baseDir, "repo-small-cap");
    mkdirSync(path.join(smallCapRepo, "n0", ".git"), { recursive: true });
    mkdirSync(path.join(smallCapRepo, "n1", ".git"), { recursive: true });
    expect(
      (
        await validateWorkspaceGitControlFiles(smallCapRepo, process.platform, {
          maxNestedDotGit: 1,
        })
      ).ok,
    ).toBe(false);
  });

  it("Group 4: live CompanionGateway, HerdrCoreLocalBridge, and HerdrCoreUxV3Service.createCheckpoint reject poisoned nested .git fast with HTTP 403 and 0 git hang", async () => {
    const baseDir = makeTempDir("linger-3812-live-");
    const outsideGitRepo = initRepo(baseDir, "live-outside-git");
    const outsidePlain = path.join(baseDir, "live-outside-plain");
    mkdirSync(outsidePlain, { recursive: true });
    const outsideMissing = path.join(baseDir, "live-outside-missing");

    const repoIsGit = initRepo(baseDir, "live-ws-is-git");
    mkdirSync(path.join(repoIsGit, "sub"), { recursive: true });
    writeFileSync(
      path.join(repoIsGit, "sub", ".git"),
      `gitdir: ${path.join(outsideGitRepo, ".git")}\n`,
    );

    const repoNotGit = initRepo(baseDir, "live-ws-not-git");
    mkdirSync(path.join(repoNotGit, "sub"), { recursive: true });
    writeFileSync(
      path.join(repoNotGit, "sub", ".git"),
      `gitdir: ${outsidePlain}\n`,
    );

    const repoMissing = initRepo(baseDir, "live-ws-missing");
    mkdirSync(path.join(repoMissing, "sub"), { recursive: true });
    writeFileSync(
      path.join(repoMissing, "sub", ".git"),
      `gitdir: ${outsideMissing}\n`,
    );

    const repoFifo = initRepo(baseDir, "live-ws-fifo");
    const nestedFifoSub = initRepo(repoFifo, "sub");
    if (process.platform !== "win32") {
      rmSync(path.join(nestedFifoSub, ".git", "HEAD"), { force: true });
      expect(tryMkfifo(path.join(nestedFifoSub, ".git", "HEAD"))).toBe(true);
    } else {
      rmSync(path.join(nestedFifoSub, ".git"), {
        recursive: true,
        force: true,
      });
      writeFileSync(
        path.join(nestedFifoSub, ".git"),
        `gitdir: ${outsideMissing}\n`,
      );
    }

    // 1. Live CompanionGateway: /companion/v1/workspaces (fast, no hang) + /workspaces/:id/git (HTTP 403 uniform error, NOT is_git: false)
    const poisonedRepos = [repoIsGit, repoNotGit, repoMissing, repoFifo];
    const { port: gwPort, token: gwToken } = await startCompanion(
      baseDir,
      poisonedRepos,
    );
    const tWs = Date.now();
    const wsListRes = await fetch(
      `http://127.0.0.1:${gwPort}/companion/v1/workspaces`,
      { headers: { authorization: `Bearer ${gwToken}` } },
    );
    const wsListMs = Date.now() - tWs;
    expect(wsListRes.status).toBe(200);
    // ratchet-ok: proves /workspaces does not hang 5s-10.6s on nested FIFO
    expect(wsListMs).toBeLessThan(2_000);
    const wsListBody = (await wsListRes.json()) as {
      workspaces: readonly { id: string; is_git: boolean }[];
    };
    expect(wsListBody.workspaces.length).toBe(poisonedRepos.length);

    const gitBodies = new Set<string>();
    for (const ws of wsListBody.workspaces) {
      const tGit = Date.now();
      const gitRes = await fetch(
        `http://127.0.0.1:${gwPort}/companion/v1/workspaces/${encodeURIComponent(ws.id)}/git`,
        { headers: { authorization: `Bearer ${gwToken}` } },
      );
      const gitMs = Date.now() - tGit;
      expect(gitRes.status).toBe(403);
      // ratchet-ok: proves /workspaces/:id/git rejects fast before 5s-10.6s FIFO hang
      expect(gitMs).toBeLessThan(1_500);
      const bodyText = await gitRes.text();
      expect(bodyText).toContain("UNSAFE_GIT_CONFIG");
      expect(bodyText).toContain(NESTED_DOT_GIT_REJECTED_MESSAGE);
      expect(bodyText).not.toContain('"is_git":false');
      gitBodies.add(bodyText);
    }
    // Identical HTTP 403 JSON payload across is_git / not_git / missing / fifo -> zero oracle.
    expect(gitBodies.size).toBe(1);

    // 2. Live HerdrCoreLocalBridge: /herdr-core/worktrees/status & /herdr-core/worktrees/remove (force: false)
    const wtMain = initRepo(baseDir, "live-wt-main");
    const wtRoot = path.join(baseDir, "live-wt-root");
    const bridgeCtx = await startHerdrBridge(baseDir);
    const createdWt = await bridgeCtx.service.createWorktree({
      repo_path: wtMain,
      branch: "linger/test-3812",
      worktree_root: wtRoot,
    });
    expect(createdWt.ok).toBe(true);
    if (!createdWt.ok) return;

    // Poison untracked sub/.git inside the linked worktree
    mkdirSync(path.join(createdWt.data.path, "sub"), { recursive: true });
    if (process.platform !== "win32") {
      expect(tryMkfifo(path.join(createdWt.data.path, "sub", ".git"))).toBe(
        true,
      );
    } else {
      writeFileSync(
        path.join(createdWt.data.path, "sub", ".git"),
        `gitdir: ${outsideMissing}\n`,
      );
    }

    const tStatus = Date.now();
    const statusRes = await fetch(
      `http://127.0.0.1:${bridgeCtx.port}/herdr-core/worktrees/status?path=${encodeURIComponent(createdWt.data.path)}`,
      { headers: bridgeCtx.headers },
    );
    const statusMs = Date.now() - tStatus;
    expect(statusRes.status).toBe(403);
    // ratchet-ok: proves /worktrees/status rejects fast without 5s-10.6s FIFO hang
    expect(statusMs).toBeLessThan(1_500);
    expect(await statusRes.text()).toContain("UNSAFE_GIT_CONFIG");

    const tRemove = Date.now();
    const removeRes = await fetch(
      `http://127.0.0.1:${bridgeCtx.port}/herdr-core/worktrees/remove`,
      {
        method: "POST",
        headers: {
          ...bridgeCtx.headers,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          repo_path: wtMain,
          path: createdWt.data.path,
          force: false,
        }),
      },
    );
    const removeMs = Date.now() - tRemove;
    expect(removeRes.status).toBe(403);
    // ratchet-ok: proves /worktrees/remove (force: false) rejects fast without 5s-10.6s FIFO hang
    expect(removeMs).toBeLessThan(1_500);
    expect(await removeRes.text()).toContain("UNSAFE_GIT_CONFIG");
    expect(existsSync(createdWt.data.path)).toBe(true);

    // 3. Live HerdrCoreUxV3Service.createCheckpoint rejects fast on poisoned nested .git
    const uxStateDir = path.join(baseDir, "ux-state");
    mkdirSync(uxStateDir, { recursive: true });
    const ux = new HerdrCoreUxV3Service({
      stateDir: uxStateDir,
      homeDir: uxStateDir,
    });
    for (const targetRepo of [repoIsGit, repoFifo]) {
      const tCp = Date.now();
      await expect(
        ux.createCheckpoint(targetRepo, "addr_3812", "msg_3812", "cp"),
      ).rejects.toThrow();
      const cpMs = Date.now() - tCp;
      // ratchet-ok: proves createCheckpoint rejects fast without 5s-10.6s FIFO hang
      expect(cpMs).toBeLessThan(1_500);
    }
  });

  it("Group 5: preserves benign nested repo, confined gitdir pointer, legitimate submodule, and linked worktrees with zero false positives", async () => {
    const baseDir = makeTempDir("linger-3812-benign-");

    // 1. Benign nested standalone repo (sub/.git/ directory)
    const nestedParent = initRepo(baseDir, "benign-nested-parent");
    initRepo(nestedParent, "sub", { "inner.txt": "nested\n" });
    expect((await validateRepoDotGitBoundary(nestedParent)).ok).toBe(true);
    expect((await validateWorkspaceGitControlFiles(nestedParent)).ok).toBe(
      true,
    );
    expect(
      await inspectWorkspaceGit(makeWs(nestedParent, "ws_benign_nested"), {}),
    ).toMatchObject({ ok: true, data: { is_git: true, branch: "main" } });
    expect(
      (await summarizeWorkspace(makeWs(nestedParent, "ws_benign_nested_sum")))
        .is_git,
    ).toBe(true);

    // 2. Benign confined gitdir: pointer inside repoRootReal (sub/.git -> ../confined-gd)
    const confinedParent = initRepo(baseDir, "benign-confined-ptr");
    const tmpSub = initRepo(baseDir, "tmp-sub-template", { "m.txt": "ok\n" });
    const confinedGd = path.join(confinedParent, "confined-gd");
    cpSync(path.join(tmpSub, ".git"), confinedGd, { recursive: true });
    mkdirSync(path.join(confinedParent, "sub"), { recursive: true });
    writeFileSync(
      path.join(confinedParent, "sub", ".git"),
      "gitdir: ../confined-gd\n",
      "utf8",
    );
    writeFileSync(
      path.join(confinedGd, "config"),
      "\n[core]\n\tworktree = ../sub\n",
      { flag: "a" },
    );
    expect((await validateRepoDotGitBoundary(confinedParent)).ok).toBe(true);
    expect(
      await inspectWorkspaceGit(
        makeWs(confinedParent, "ws_benign_confined_ptr"),
        {},
      ),
    ).toMatchObject({ ok: true, data: { is_git: true } });

    // 3. Legitimate submodule + linked worktree with initialized submodule
    const subSrc = initRepo(baseDir, "benign-sub-src", { "lib.ts": "1\n" });
    const superRepo = initRepo(baseDir, "benign-super", { "app.ts": "1\n" });
    runSetupGit(superRepo, [
      "-c",
      "protocol.file.allow=always",
      "submodule",
      "add",
      pathToFileURL(subSrc).href,
      "sub",
    ]);
    runSetupGit(superRepo, ["commit", "-m", "chore: add sub"]);

    const linkedWtRaw = path.join(baseDir, "benign-super-wt");
    runSetupGit(superRepo, [
      "worktree",
      "add",
      "-b",
      "feat/benign-wt",
      linkedWtRaw,
    ]);
    const linkedWt = realpathSync.native(linkedWtRaw);
    runSetupGit(linkedWt, [
      "-c",
      "protocol.file.allow=always",
      "submodule",
      "update",
      "--init",
    ]);

    // Also test a linked worktree checked out INSIDE the main repo
    const innerWtRaw = path.join(superRepo, "worktrees", "inner-wt");
    mkdirSync(path.dirname(innerWtRaw), { recursive: true });
    runSetupGit(superRepo, [
      "worktree",
      "add",
      "-b",
      "feat/inner-wt",
      innerWtRaw,
    ]);

    const uxState = path.join(baseDir, "benign-ux-state");
    mkdirSync(uxState, { recursive: true });
    const ux = new HerdrCoreUxV3Service({
      stateDir: uxState,
      homeDir: uxState,
    });

    for (const dir of [superRepo, linkedWt, path.join(superRepo, "sub")]) {
      expect((await validateRepoDotGitBoundary(dir)).ok, `benign ${dir}`).toBe(
        true,
      );
      expect(
        (await validateWorkspaceGitControlFiles(dir)).ok,
        `standalone benign ${dir}`,
      ).toBe(true);
      expect(
        await inspectWorkspaceGit(makeWs(dir, `ws_${path.basename(dir)}`), {}),
      ).toMatchObject({ ok: true, data: { is_git: true } });
    }
    const cp = await ux.createCheckpoint(
      nestedParent,
      "addr_benign",
      "msg_benign",
      "benign cp",
    );
    expect(cp.id).toBeTruthy();
  });

  it("Group 6: Companion P2-Obs-1 (git gc + local clone hardlinked objects/info/packs & commit-graph vs forged/oversized) and P3-Obs-2 (sibling config.worktree parity)", async () => {
    const baseDir = makeTempDir("linger-3812-companion-");

    // --- P2-Obs-1: real git gc + update-server-info + commit-graph + local submodule clone ---
    const subSrc = initRepo(baseDir, "p2-sub-src", { "mod.ts": "export 1;\n" });
    runSetupGit(subSrc, ["gc"]);
    runSetupGit(subSrc, ["update-server-info"]);
    runSetupGit(subSrc, ["commit-graph", "write", "--reachable"]);

    const superGc = initRepo(baseDir, "p2-super-gc", { "root.ts": "1\n" });
    runSetupGit(superGc, [
      "-c",
      "protocol.file.allow=always",
      "submodule",
      "add",
      subSrc,
      "sub",
    ]);
    runSetupGit(superGc, ["commit", "-m", "chore: add gc local sub"]);

    const modPacks = path.join(
      superGc,
      ".git",
      "modules",
      "sub",
      "objects",
      "info",
      "packs",
    );
    const modCg = path.join(
      superGc,
      ".git",
      "modules",
      "sub",
      "objects",
      "info",
      "commit-graph",
    );
    expect(existsSync(modPacks)).toBe(true);
    expect(existsSync(modCg)).toBe(true);
    if (process.platform !== "win32") {
      expect(
        lstatSync(modPacks, { bigint: true }).nlink,
      ).toBeGreaterThanOrEqual(2n);
      expect(lstatSync(modCg, { bigint: true }).nlink).toBeGreaterThanOrEqual(
        2n,
      );
    }
    expect((await validateRepoDotGitBoundary(superGc)).ok).toBe(true);
    expect(
      await inspectWorkspaceGit(makeWs(superGc, "ws_p2_gc_ok"), {}),
    ).toMatchObject({ ok: true, data: { is_git: true } });

    // P2-Obs-1 Adversarial 1: forged hardlinked objects/info/packs (path traversal & secret text) -> REJECTED!
    const forgedPacksSrc = path.join(baseDir, "forged-packs.txt");
    writeFileSync(forgedPacksSrc, "P ../outside.pack\n", "utf8");
    const forgedPacksRepo = initRepo(baseDir, "p2-forged-packs");
    const forgedPacksDst = path.join(
      forgedPacksRepo,
      ".git",
      "modules",
      "sub",
      "objects",
      "info",
      "packs",
    );
    mkdirSync(path.dirname(forgedPacksDst), { recursive: true });
    linkSync(forgedPacksSrc, forgedPacksDst);
    await assertBlockedNestedFastZeroSpawns(
      baseDir,
      forgedPacksRepo,
      "p2_forged_packs",
      { expectUniformNestedReason: false },
    );

    // P2-Obs-1 Adversarial 2: oversized (> 256 KiB) hardlinked objects/info/packs -> REJECTED!
    const bigPacksSrc = path.join(baseDir, "big-packs.txt");
    const validLine = `P pack-${"a".repeat(40)}.pack\n`;
    writeFileSync(
      bigPacksSrc,
      validLine.repeat(Math.ceil((260 * 1024) / validLine.length)),
      "utf8",
    );
    const bigPacksRepo = initRepo(baseDir, "p2-big-packs");
    const bigPacksDst = path.join(
      bigPacksRepo,
      ".git",
      "modules",
      "sub",
      "objects",
      "info",
      "packs",
    );
    mkdirSync(path.dirname(bigPacksDst), { recursive: true });
    linkSync(bigPacksSrc, bigPacksDst);
    await assertBlockedNestedFastZeroSpawns(
      baseDir,
      bigPacksRepo,
      "p2_oversized_packs",
      { expectUniformNestedReason: false },
    );

    // P2-Obs-1 Adversarial 3: forged hardlinked objects/info/commit-graph (wrong magic) -> REJECTED!
    const forgedCgSrc = path.join(baseDir, "forged-cg.bin");
    writeFileSync(forgedCgSrc, "SECRET_NOT_CGPH_HEADER\n", "utf8");
    const forgedCgRepo = initRepo(baseDir, "p2-forged-cg");
    const forgedCgDst = path.join(
      forgedCgRepo,
      ".git",
      "modules",
      "sub",
      "objects",
      "info",
      "commit-graph",
    );
    mkdirSync(path.dirname(forgedCgDst), { recursive: true });
    linkSync(forgedCgSrc, forgedCgDst);
    await assertBlockedNestedFastZeroSpawns(
      baseDir,
      forgedCgRepo,
      "p2_forged_commit_graph",
      { expectUniformNestedReason: false },
    );

    // P2-Obs-1 Adversarial 4: root .git/objects/info/packs hardlink stays strictly rejected even with valid format!
    const validPacksSrc = path.join(baseDir, "valid-packs.txt");
    writeFileSync(validPacksSrc, validLine, "utf8");
    const rootHlPacksRepo = initRepo(baseDir, "p2-root-hl-packs");
    const rootPacksDst = path.join(
      rootHlPacksRepo,
      ".git",
      "objects",
      "info",
      "packs",
    );
    mkdirSync(path.dirname(rootPacksDst), { recursive: true });
    linkSync(validPacksSrc, rootPacksDst);
    await assertBlockedNestedFastZeroSpawns(
      baseDir,
      rootHlPacksRepo,
      "p2_root_hl_packs_rejected",
      { expectUniformNestedReason: false },
    );

    // --- P3-Obs-2: sibling config.worktree fail-closed parity ---
    const victimRepo = initRepo(baseDir, "p3-victim");
    const wtMain = initRepo(baseDir, "p3-wt-main");
    runSetupGit(wtMain, ["config", "extensions.worktreeConfig", "true"]);
    const wtLinkedRaw = path.join(baseDir, "p3-wt-linked");
    runSetupGit(wtMain, ["worktree", "add", "-b", "feat/p3", wtLinkedRaw]);
    const wtLinked = realpathSync.native(wtLinkedRaw);
    const wtAdminName = readdirSync(path.join(wtMain, ".git", "worktrees"))[0]!;
    const wtAdminDir = path.join(wtMain, ".git", "worktrees", wtAdminName);

    // 3a. Sibling config.worktree with extensions.refStorage URI -> rejected from main repo with 0 spawns!
    writeFileSync(
      path.join(wtAdminDir, "config.worktree"),
      `[extensions]\n\trefStorage = files://${victimRepo}/.git\n`,
      "utf8",
    );
    await assertBlockedNestedFastZeroSpawns(
      baseDir,
      wtMain,
      "p3_sibling_refstorage_uri",
      { expectUniformNestedReason: false },
    );

    // 3b. Sibling config.worktree transitive [include] -> file containing [includeIf] -> rejected from main repo!
    writeFileSync(
      path.join(wtAdminDir, "smuggled.cfg"),
      '[includeIf "gitdir:/"]\n\tpath = /etc/hosts\n',
      "utf8",
    );
    writeFileSync(
      path.join(wtAdminDir, "config.worktree"),
      "[include]\n\tpath = ./smuggled.cfg\n",
      "utf8",
    );
    await assertBlockedNestedFastZeroSpawns(
      baseDir,
      wtMain,
      "p3_sibling_transitive_includeif",
      { expectUniformNestedReason: false },
    );

    // 3c. Direct [includeIf] in linked config.worktree -> rejected when inspecting linked worktree directly!
    const outsideInc = path.join(baseDir, "outside-wt.cfg");
    writeFileSync(outsideInc, "[user]\n\tname = outside\n", "utf8");
    writeFileSync(
      path.join(wtAdminDir, "config.worktree"),
      `[includeIf "onbranch:feat/**"]\n\tpath = ${outsideInc}\n`,
      "utf8",
    );
    await assertBlockedNestedFastZeroSpawns(
      baseDir,
      wtLinked,
      "p3_direct_wt_includeif",
      { expectUniformNestedReason: false },
    );
  });

  // -------------------------------------------------------------------------
  // Group 7 (R2): Zero outside FS calls (lstat/stat/realpath/open) for:
  //   - P1-1: Relative `..` leave-and-reenter detours (`gitdir:` & `commondir`)
  //           on normal repos and linked worktrees.
  //   - P1-2: Standalone `validateRepoLocalConfigFiles`,
  //           `validateWorkspaceGitControlFiles`, and `createCheckpoint` on
  //           absolute outside `gitdir:` targets.
  // -------------------------------------------------------------------------
  it("blocks relative leave-and-reenter detours and standalone absolute outside gitdir targets with zero outside FS syscalls (#3812 R2)", async () => {
    const baseDir = makeTempDir();
    const outsideExistingRepo = initRepo(baseDir, "r2-outside-existing-repo");
    const outsideExistingPlain = path.join(
      baseDir,
      "r2-outside-existing-plain",
    );
    mkdirSync(outsideExistingPlain, { recursive: true });
    const outsideMissing = path.join(baseDir, "r2-outside-missing-never");
    const outsideNeedles = [
      "r2-outside-existing-repo",
      "r2-outside-existing-plain",
      "r2-outside-missing-never",
      "r2-outside-wt-sibling",
    ];

    async function captureFsPaths<T>(fn: () => Promise<T>): Promise<{
      readonly result: T;
      readonly lstatPaths: string[];
      readonly allPaths: string[];
    }> {
      const lstatPaths: string[] = [];
      const allPaths: string[] = [];
      const origLstat = fs.promises.lstat.bind(fs.promises);
      const origStat = fs.promises.stat.bind(fs.promises);
      const origRealpath = fs.promises.realpath.bind(fs.promises);
      const origOpen = fs.promises.open.bind(fs.promises);
      const rec = (p: unknown, target: string[]) => {
        const s = typeof p === "string" ? p : String(p);
        target.push(s);
        allPaths.push(s);
      };
      const spies = [
        vi.spyOn(fs.promises, "lstat").mockImplementation(async (p, opts) => {
          rec(p, lstatPaths);
          return origLstat(p, opts as never);
        }),
        vi.spyOn(fs.promises, "stat").mockImplementation(async (p, opts) => {
          rec(p, []);
          return origStat(p, opts as never);
        }),
        vi
          .spyOn(fs.promises, "realpath")
          .mockImplementation(async (p, opts) => {
            rec(p, []);
            return origRealpath(p, opts as never);
          }),
        vi
          .spyOn(fs.promises, "open")
          .mockImplementation(async (p, flags, mode) => {
            rec(p, []);
            return origOpen(p, flags, mode);
          }),
      ];
      try {
        const result = await fn();
        return { result, lstatPaths, allPaths };
      } finally {
        for (const spy of spies) spy.mockRestore();
      }
    }

    function assertZeroOutsideTouches(
      label: string,
      lstatPaths: readonly string[],
      allPaths: readonly string[],
    ): void {
      // Positive control: prove spies genuinely recorded in-repo lstat calls.
      expect(
        lstatPaths.length,
        `${label}: spy must observe in-repo lstat calls`,
      ).toBeGreaterThan(0);
      const outsideHits = allPaths.filter((p) =>
        outsideNeedles.some((needle) => p.includes(needle)),
      );
      expect(outsideHits, `${label}: zero outside FS calls allowed`).toEqual(
        [],
      );
    }

    // Prepare normal repo with a valid confined bare gitdir inside repo.
    const repoName = "r2-normal-repo";
    const repo = initRepo(baseDir, repoName);
    const confinedGd = path.join(repo, "confined-gd");
    runSetupGit(repo, ["init", "--bare", confinedGd]);
    const subDir = path.join(repo, "sub");
    mkdirSync(subDir, { recursive: true });
    const symToOutside = path.join(subDir, "sym-to-outside");
    symlinkSync(outsideExistingPlain, symToOutside);

    const parentBase = path.basename(baseDir);
    const dotGitFile = path.join(subDir, ".git");
    const uxState = path.join(baseDir, "r2-ux-state");
    mkdirSync(uxState, { recursive: true });
    const uxSvc = new HerdrCoreUxV3Service({
      stateDir: uxState,
      homeDir: uxState,
    });

    const p1Vectors: readonly {
      readonly label: string;
      readonly target: string;
    }[] = [
      // P1-1: Relative `..` leave-and-reenter detours (existing vs missing outside dir)
      {
        label: "rel_leave_reenter_existing_2up",
        target: `../../r2-outside-existing-plain/../${repoName}/confined-gd`,
      },
      {
        label: "rel_leave_reenter_missing_2up",
        target: `../../r2-outside-missing-never/../${repoName}/confined-gd`,
      },
      {
        label: "rel_leave_reenter_existing_3up",
        target: `../../../${parentBase}/r2-outside-existing-plain/../${repoName}/confined-gd`,
      },
      {
        label: "rel_leave_reenter_self_repo",
        target: `../../${repoName}/confined-gd`,
      },
      {
        label: "rel_escape_existing_plain",
        target: "../../r2-outside-existing-plain",
      },
      {
        label: "rel_escape_missing",
        target: "../../r2-outside-missing-never",
      },
      {
        label: "rel_in_repo_symlink_to_outside",
        target: "./sym-to-outside/gd",
      },
      // P1-2: Absolute outside targets (existing repo, existing plain, missing, and abs leave-and-reenter)
      {
        label: "abs_outside_existing_repo",
        target: path.join(outsideExistingRepo, ".git"),
      },
      {
        label: "abs_outside_existing_plain",
        target: outsideExistingPlain,
      },
      {
        label: "abs_outside_missing",
        target: outsideMissing,
      },
      {
        label: "abs_leave_reenter_existing",
        target: `${repo}/sub/../../r2-outside-existing-plain/../${repoName}/confined-gd`,
      },
    ];

    for (const vec of p1Vectors) {
      writeFileSync(dotGitFile, `gitdir: ${vec.target}\n`, "utf8");

      // 1. validateRepoDotGitBoundary
      const bCap = await captureFsPaths(() =>
        validateRepoDotGitBoundary(repo, process.platform),
      );
      expect(bCap.result, `${vec.label}: boundary`).toEqual({
        ok: false,
        reason: NESTED_DOT_GIT_REJECTED_MESSAGE,
      });
      assertZeroOutsideTouches(
        `${vec.label}: boundary`,
        bCap.lstatPaths,
        bCap.allPaths,
      );

      // 2. Standalone validateRepoLocalConfigFiles
      const cfgCap = await captureFsPaths(() =>
        validateRepoLocalConfigFiles({
          repoRootReal: repo,
          gitDirReal: path.join(repo, ".git"),
          commonDirReal: path.join(repo, ".git"),
          platform: process.platform,
        }),
      );
      expect(
        cfgCap.result,
        `${vec.label}: validateRepoLocalConfigFiles`,
      ).toEqual({
        ok: false,
        reason: NESTED_DOT_GIT_REJECTED_MESSAGE,
      });
      assertZeroOutsideTouches(
        `${vec.label}: validateRepoLocalConfigFiles`,
        cfgCap.lstatPaths,
        cfgCap.allPaths,
      );

      // 3. Standalone validateWorkspaceGitControlFiles (used by ux-v3 prefilter)
      const wsCap = await captureFsPaths(() =>
        validateWorkspaceGitControlFiles(repo, process.platform),
      );
      expect(
        wsCap.result,
        `${vec.label}: validateWorkspaceGitControlFiles`,
      ).toEqual({
        ok: false,
        reason: NESTED_DOT_GIT_REJECTED_MESSAGE,
      });
      assertZeroOutsideTouches(
        `${vec.label}: validateWorkspaceGitControlFiles`,
        wsCap.lstatPaths,
        wsCap.allPaths,
      );

      // 4. ux-v3 guards + live HerdrCoreUxV3Service.createCheckpoint
      const uxCap = await captureFsPaths(async () => {
        const errs: string[] = [];
        for (const fn of [
          () => assertSafeUxV3GitControlFiles(repo),
          () => resolveSafeUxV3GitDirs(repo),
          () =>
            uxSvc.createCheckpoint(
              repo,
              "addr_3812_r2",
              `msg_${vec.label}`,
              "cp",
            ),
        ]) {
          try {
            await fn();
            errs.push("UNEXPECTED_SUCCESS");
          } catch (error) {
            errs.push(error instanceof Error ? error.message : String(error));
          }
        }
        return errs;
      });
      for (const msg of uxCap.result) {
        expect(msg, `${vec.label}: ux-v3 error`).toBe(
          NESTED_DOT_GIT_REJECTED_MESSAGE,
        );
      }
      assertZeroOutsideTouches(
        `${vec.label}: ux-v3 + createCheckpoint`,
        uxCap.lstatPaths,
        uxCap.allPaths,
      );

      // 5. Real runHardenedGit fails closed with 0 git execve spawns
      await assertBlockedNestedFastZeroSpawns(baseDir, repo, `r2_${vec.label}`);
    }

    // --- P1-1 commondir leave-and-reenter detour (existing vs missing) ---
    writeFileSync(dotGitFile, "gitdir: ../confined-gd\n", "utf8");
    const commondirFile = path.join(confinedGd, "commondir");
    for (const [label, target] of [
      [
        "commondir_leave_reenter_existing",
        `../../r2-outside-existing-plain/../${repoName}/.git`,
      ],
      [
        "commondir_leave_reenter_missing",
        `../../r2-outside-missing-never/../${repoName}/.git`,
      ],
      ["commondir_abs_outside", path.join(outsideExistingRepo, ".git")],
    ] as const) {
      writeFileSync(commondirFile, `${target}\n`, "utf8");
      for (const [pathLabel, fn] of [
        ["boundary", () => validateRepoDotGitBoundary(repo, process.platform)],
        [
          "validateRepoLocalConfigFiles",
          () =>
            validateRepoLocalConfigFiles({
              repoRootReal: repo,
              gitDirReal: path.join(repo, ".git"),
              commonDirReal: path.join(repo, ".git"),
              platform: process.platform,
            }),
        ],
        [
          "validateWorkspaceGitControlFiles",
          () => validateWorkspaceGitControlFiles(repo, process.platform),
        ],
      ] as const) {
        const cap = await captureFsPaths(fn);
        expect(cap.result, `${label}: ${pathLabel}`).toEqual({
          ok: false,
          reason: NESTED_DOT_GIT_REJECTED_MESSAGE,
        });
        assertZeroOutsideTouches(
          `${label}: ${pathLabel}`,
          cap.lstatPaths,
          cap.allPaths,
        );
      }
    }
    rmSync(commondirFile, { force: true });
    // Restore benign confined gitdir and verify it STILL passes!
    expect((await validateRepoDotGitBoundary(repo, process.platform)).ok).toBe(
      true,
    );
    expect(
      (
        await validateRepoLocalConfigFiles({
          repoRootReal: repo,
          gitDirReal: path.join(repo, ".git"),
          commonDirReal: path.join(repo, ".git"),
          platform: process.platform,
        })
      ).ok,
    ).toBe(true);

    // --- P1-1 Linked worktree: legitimate cross-root submodule PASSES, detours FAIL with 0 outside FS calls ---
    const subUpstream = initRepo(baseDir, "r2-sub-upstream");
    const wtMainName = "r2-wt-main";
    const wtMain = initRepo(baseDir, wtMainName);
    runSetupGit(wtMain, [
      "-c",
      "protocol.file.allow=always",
      "submodule",
      "add",
      pathToFileURL(subUpstream).href,
      "vendor/sub",
    ]);
    runSetupGit(wtMain, ["commit", "-m", "feat: add submodule"]);
    const wtLinkedName = "r2-wt-linked";
    const wtLinkedRaw = path.join(baseDir, wtLinkedName);
    runSetupGit(wtMain, ["worktree", "add", "-b", "feat/r2-wt", wtLinkedRaw]);
    const wtLinked = realpathSync.native(wtLinkedRaw);
    runSetupGit(wtLinked, [
      "-c",
      "protocol.file.allow=always",
      "submodule",
      "update",
      "--init",
      "--recursive",
    ]);
    const wtAdminName = readdirSync(path.join(wtMain, ".git", "worktrees"))[0]!;
    const wtAdminDir = path.join(wtMain, ".git", "worktrees", wtAdminName);

    // Real Git's cross-root submodule pointer inside linked worktree MUST pass!
    expect(
      (await validateRepoDotGitBoundary(wtLinked, process.platform)).ok,
    ).toBe(true);
    expect(
      (await validateWorkspaceGitControlFiles(wtLinked, process.platform)).ok,
    ).toBe(true);
    expect(
      (
        await validateRepoLocalConfigFiles({
          repoRootReal: wtLinked,
          gitDirReal: wtAdminDir,
          commonDirReal: path.join(wtMain, ".git"),
          isVerifiedLinkedWorktree: true,
          platform: process.platform,
        })
      ).ok,
    ).toBe(true);
    await expect(
      assertSafeUxV3GitControlFiles(wtLinked),
    ).resolves.toBeUndefined();

    // Now add detour attacks inside the linked worktree -> ALL fail with 0 outside FS calls!
    const wtConfinedGd = path.join(wtLinked, "wt-confined-gd");
    runSetupGit(wtLinked, ["init", "--bare", wtConfinedGd]);
    const wtMainSibling = path.join(wtMain, "r2-outside-wt-sibling");
    mkdirSync(wtMainSibling, { recursive: true });
    const wtEvilSub = path.join(wtLinked, "evil-sub");
    mkdirSync(wtEvilSub, { recursive: true });
    const wtEvilDotGit = path.join(wtEvilSub, ".git");
    const wtDetours = [
      `../../r2-outside-existing-plain/../${wtLinkedName}/wt-confined-gd`,
      `../../r2-outside-missing-never/../${wtLinkedName}/wt-confined-gd`,
      `../../r2-outside-existing-plain/../${wtMainName}/.git/worktrees/${wtAdminName}/modules/vendor/sub`,
      `../../${wtMainName}/r2-outside-wt-sibling/../.git/worktrees/${wtAdminName}/modules/vendor/sub`,
      `../../../${parentBase}/${wtMainName}/.git/worktrees/${wtAdminName}/modules/vendor/sub`,
    ];
    for (const detour of wtDetours) {
      writeFileSync(wtEvilDotGit, `gitdir: ${detour}\n`, "utf8");
      for (const [pathLabel, fn] of [
        [
          "boundary",
          () => validateRepoDotGitBoundary(wtLinked, process.platform),
        ],
        [
          "validateRepoLocalConfigFiles",
          () =>
            validateRepoLocalConfigFiles({
              repoRootReal: wtLinked,
              gitDirReal: wtAdminDir,
              commonDirReal: path.join(wtMain, ".git"),
              isVerifiedLinkedWorktree: true,
              platform: process.platform,
            }),
        ],
        [
          "validateWorkspaceGitControlFiles",
          () => validateWorkspaceGitControlFiles(wtLinked, process.platform),
        ],
      ] as const) {
        const cap = await captureFsPaths(fn);
        expect(cap.result, `wt detour ${detour} (${pathLabel})`).toEqual({
          ok: false,
          reason: NESTED_DOT_GIT_REJECTED_MESSAGE,
        });
        assertZeroOutsideTouches(
          `wt detour ${detour} (${pathLabel})`,
          cap.lstatPaths,
          cap.allPaths,
        );
      }
    }
  });
});
