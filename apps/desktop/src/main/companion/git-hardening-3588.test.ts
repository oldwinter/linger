import { execFileSync } from "node:child_process";
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { HerdrCoreLocalBridge } from "../herdr-core/local-bridge.js";
import { HerdrCoreUxV3Service } from "../herdr-core/ux-v3.js";
import {
  assertSafeUxV3GitControlFiles,
  resolveSafeUxV3GitDirs,
} from "../herdr-core/ux-v3-git-guard.js";
import { HerdrCoreWorktreeService } from "../herdr-core/worktree-service.js";
import { silentLog } from "../test-support.js";
import { CompanionGateway } from "./gateway.js";
import {
  UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE,
  buildHardenedGitSubprocessEnv,
  createGitHardeningSession,
  hardenedGitPrefixArgs,
  probeDynamicGitConfigOverrides,
  staticHardenedGitConfigPairs,
  validateRepoDotGitBoundary,
} from "./git-hardening.js";
import {
  parseCoreWorktreeValuesFromConfigText,
  parseRepoLocalIncludesFromConfigText,
} from "./git-hardening-config-parse.js";
import { validateGitDirInternals } from "./git-hardening-internals.js";
import { PairingManager, ensureHostId } from "./pairing.js";
import {
  inspectWorkspaceGit,
  summarizeWorkspace,
  type ResolvedWorkspaceRoot,
} from "./workspace-inspector.js";

function runSetupGit(cwd: string, args: readonly string[]): string {
  return execFileSync("git", [...args], {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Alice",
      GIT_AUTHOR_EMAIL: "alice@linger.dev",
      GIT_COMMITTER_NAME: "Alice",
      GIT_COMMITTER_EMAIL: "alice@linger.dev",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
}

function initRepo(
  baseDir: string,
  name: string,
  files: Readonly<Record<string, string>>,
  extraInitArgs: readonly string[] = [],
): string {
  const repoDir = path.join(baseDir, name);
  mkdirSync(repoDir, { recursive: true });
  runSetupGit(repoDir, ["init", "-b", "main", ...extraInitArgs]);
  runSetupGit(repoDir, ["config", "commit.gpgsign", "false"]);
  for (const [relPath, content] of Object.entries(files)) {
    const absPath = path.join(repoDir, relPath);
    mkdirSync(path.dirname(absPath), { recursive: true });
    writeFileSync(absPath, content, "utf8");
    runSetupGit(repoDir, ["add", "--", relPath]);
  }
  runSetupGit(repoDir, ["commit", "-m", "feat: initial seed"]);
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

function supportsReftableInit(baseDir: string): boolean {
  const probeDir = path.join(baseDir, "reftable-capability-probe");
  mkdirSync(probeDir, { recursive: true });
  try {
    runSetupGit(probeDir, ["init", "--ref-format=reftable", "-b", "main"]);
    return existsSync(path.join(probeDir, ".git", "reftable", "tables.list"));
  } catch {
    return false;
  } finally {
    rmSync(probeDir, { recursive: true, force: true });
  }
}

describe("Issue #3588 4xP1: loose objects fan-out, reftable dual defect, single-pass git config lexer, and diff/excludes/mailmap oracles", () => {
  const cleanups: (() => Promise<void> | void)[] = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn();
    }
  });

  function makeTempDir(prefix = "linger-3588-"): string {
    const dir = realpathSync.native(
      mkdtempSync(path.join(os.tmpdir(), prefix)),
    );
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
  }

  async function startCompanion(baseDir: string, repoDir: string) {
    const gwDir = path.join(baseDir, `gw-${cleanups.length}`);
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
      getHostName: () => "Host3588",
      getTlsFingerprint: () => "",
      getTenantId: () => "tenant_3588",
      mintDeviceSession: async () => ({
        sessionCookie: "sess_3588",
        sessionMode: "dedicated",
        tenantId: "tenant_3588",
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
      getHostName: () => "Host3588",
      desktopVersion: "0.17.0",
      hostname: "host-3588.local",
      getAddresses: () => ({
        lan: ["127.0.0.1"],
        tailscale: [],
        allIps: ["127.0.0.1"],
      }),
      getTeamHubBaseUrl: () => `http://127.0.0.1:${upstreamPort}`,
      getDocumentRuntimeUrl: () => `http://127.0.0.1:${upstreamPort}`,
      getStatusSnapshot: () => ({
        computer_id: "comp_3588",
        daemon_connection: "online",
        runtime_state: "ready",
        active_operations: 0,
        prevent_sleep: false,
        local_server_phase: "ready",
        local_models_degraded: false,
        server_url_mode: "local",
      }),
      getWorkspaceRoots: () => [{ path: repoDir, name: "Untrusted WS" }],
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
    const listRes = await fetch(
      `http://127.0.0.1:${port}/companion/v1/workspaces`,
      { headers: { authorization: `Bearer ${token}` } },
    );
    expect(listRes.status).toBe(200);
    const { workspaces } = (await listRes.json()) as {
      workspaces: readonly { readonly id: string }[];
    };
    const wsId = workspaces[0]!.id;
    return {
      async getGit(qs = ""): Promise<Response> {
        return fetch(
          `http://127.0.0.1:${port}/companion/v1/workspaces/${encodeURIComponent(wsId)}/git${qs}`,
          { headers: { authorization: `Bearer ${token}` } },
        );
      },
    };
  }

  async function startHerdr(stateDir: string) {
    const service = new HerdrCoreWorktreeService({
      stateDir,
      detectPr: async () => null,
    });
    const bridge = new HerdrCoreLocalBridge({ worktreeService: service });
    const port = await bridge.start();
    cleanups.push(() => bridge.stop());
    return { service, bridge, port };
  }

  it("Group 1 (P1-1): blocks loose object fan-out symlinks, hardlinks (.env blob alias), FIFOs, nested subdirs, and unbounded entry counts while allowing normal loose objects", async () => {
    const baseDir = makeTempDir("linger-3588-p1-1-");
    const secretNeedle = "VICTIM_ENV_SECRET_3588=top_secret_token_3588";
    const victimRepo = initRepo(baseDir, "victim", {
      ".env": `${secretNeedle}\n`,
    });
    const victimBlobOid = runSetupGit(victimRepo, [
      "rev-parse",
      "HEAD:.env",
    ]).trim();
    const fanout = victimBlobOid.slice(0, 2);
    const rest = victimBlobOid.slice(2);
    const victimLooseObj = path.join(
      victimRepo,
      ".git",
      "objects",
      fanout,
      rest,
    );
    expect(existsSync(victimLooseObj)).toBe(true);

    const { service } = await startHerdr(path.join(baseDir, "wt-state"));
    const unsafe403 = { ok: false, status: 403, code: "UNSAFE_GIT_CONFIG" };

    const assertBlockedFast = async (wsDir: string, label: string) => {
      const t0 = Date.now();
      const boundary = await validateRepoDotGitBoundary(wsDir);
      expect(boundary.ok, `${label}: boundary`).toBe(false);

      const session = createGitHardeningSession();
      const probe = await probeDynamicGitConfigOverrides(wsDir, {
        probeSession: session,
      });
      expect(probe.ok, `${label}: probe`).toBe(false);
      expect(session.probeSpawns, `${label}: 0 git spawns`).toBe(0);

      const ws = makeWs(wsDir, `ws_${label}`);
      for (const staged of [false, true]) {
        const insp = await inspectWorkspaceGit(ws, { staged });
        expect(insp, `${label}: inspect staged=${staged}`).toMatchObject(
          unsafe403,
        );
        expect(JSON.stringify(insp)).not.toContain(secretNeedle);
      }

      const gw = await startCompanion(baseDir, wsDir);
      const resp = await gw.getGit("?staged=true");
      const body = await resp.text();
      expect(resp.status, `${label}: HTTP 403`).toBe(403);
      expect(body).not.toContain(secretNeedle);

      expect(
        await service.inspectStatus(wsDir, { includePr: false }),
        `${label}: herdr inspectStatus`,
      ).toMatchObject(unsafe403);
      await expect(
        assertSafeUxV3GitControlFiles(wsDir),
        `${label}: ux-v3 guard`,
      ).rejects.toThrow();

      expect(Date.now() - t0, `${label}: fast fail without hang`).toBeLessThan(
        2_000,
      );
    };

    // 1a. Hardlinked loose object aliasing victim .env blob as staged innocent.txt
    const wsHl = initRepo(baseDir, "ws-loose-hardlink", {
      "innocent.txt": "clean\n",
    });
    const hlFanoutDir = path.join(wsHl, ".git", "objects", fanout);
    mkdirSync(hlFanoutDir, { recursive: true });
    const hlObjPath = path.join(hlFanoutDir, rest);
    linkSync(victimLooseObj, hlObjPath);
    expect(lstatSync(hlObjPath, { bigint: true }).nlink).toBeGreaterThanOrEqual(
      2n,
    );
    runSetupGit(wsHl, [
      "update-index",
      "--add",
      "--cacheinfo",
      `100644,${victimBlobOid},innocent.txt`,
    ]);
    await assertBlockedFast(wsHl, "loose_hardlink_env_alias");

    if (process.platform !== "win32") {
      // 1b. Symlinked loose object aliasing victim .env blob as innocent.txt
      const wsSym = initRepo(baseDir, "ws-loose-symlink", {
        "innocent.txt": "clean\n",
      });
      const symFanoutDir = path.join(wsSym, ".git", "objects", fanout);
      mkdirSync(symFanoutDir, { recursive: true });
      symlinkSync(victimLooseObj, path.join(symFanoutDir, rest));
      runSetupGit(wsSym, [
        "update-index",
        "--add",
        "--cacheinfo",
        `100644,${victimBlobOid},innocent.txt`,
      ]);
      await assertBlockedFast(wsSym, "loose_symlink_env_alias");

      // 1c. POSIX FIFO inside .git/objects/<aa>/<38hex> (no 5s hang)
      const wsFifo = initRepo(baseDir, "ws-loose-fifo", { "a.txt": "ok\n" });
      const fifoDir = path.join(wsFifo, ".git", "objects", "aa");
      mkdirSync(fifoDir, { recursive: true });
      const fifoObj = path.join(
        fifoDir,
        "0123456789abcdef0123456789abcdef012345",
      );
      expect(tryMkfifo(fifoObj)).toBe(true);
      await assertBlockedFast(wsFifo, "loose_fifo");

      // 1d. Symlinked fan-out directory .git/objects/<aa> -> victim/.git/objects/<aa>
      const wsSymFanout = initRepo(baseDir, "ws-sym-fanout", {
        "a.txt": "ok\n",
      });
      rmSync(path.join(wsSymFanout, ".git", "objects", fanout), {
        recursive: true,
        force: true,
      });
      symlinkSync(
        path.join(victimRepo, ".git", "objects", fanout),
        path.join(wsSymFanout, ".git", "objects", fanout),
      );
      await assertBlockedFast(wsSymFanout, "symlink_fanout_dir");

      // 1e. Arbitrary non-hex subdir under .git/objects/ with a symlink/FIFO
      const wsOtherSub = initRepo(baseDir, "ws-other-obj-sub", {
        "a.txt": "ok\n",
      });
      const extraDir = path.join(wsOtherSub, ".git", "objects", "custom-dir");
      mkdirSync(extraDir, { recursive: true });
      symlinkSync(victimLooseObj, path.join(extraDir, "leak"));
      await assertBlockedFast(wsOtherSub, "other_objects_subdir_symlink");

      // 1f. Nested directory inside loose object fan-out dir fails closed
      const wsNestedFanout = initRepo(baseDir, "ws-nested-fanout", {
        "a.txt": "ok\n",
      });
      mkdirSync(
        path.join(wsNestedFanout, ".git", "objects", "ab", "nested-dir"),
        { recursive: true },
      );
      await assertBlockedFast(wsNestedFanout, "nested_dir_in_fanout");

      // 1g. FIFO in .git/objects/info/commit-graph fails closed
      const wsInfoFifo = initRepo(baseDir, "ws-info-fifo", { "a.txt": "ok\n" });
      mkdirSync(path.join(wsInfoFifo, ".git", "objects", "info"), {
        recursive: true,
      });
      expect(
        tryMkfifo(
          path.join(wsInfoFifo, ".git", "objects", "info", "commit-graph"),
        ),
      ).toBe(true);
      await assertBlockedFast(wsInfoFifo, "objects_info_fifo");
    }

    // 1h. Benign repo with multiple loose objects passes, and bounded entry cap fails closed
    const benignRepo = initRepo(baseDir, "ws-benign-loose", {
      "file-0.txt": "v0\n",
    });
    for (let i = 1; i <= 10; i += 1) {
      writeFileSync(path.join(benignRepo, `file-${i}.txt`), `v${i}\n`);
      runSetupGit(benignRepo, ["add", `file-${i}.txt`]);
      runSetupGit(benignRepo, ["commit", "-m", `commit ${i}`]);
    }
    writeFileSync(path.join(benignRepo, "file-0.txt"), "v0-dirty\n");
    expect(await validateRepoDotGitBoundary(benignRepo)).toMatchObject({
      ok: true,
    });
    expect(
      await inspectWorkspaceGit(makeWs(benignRepo, "ws_benign_loose"), {}),
    ).toMatchObject({ ok: true, data: { is_git: true } });

    const benignGitDir = realpathSync.native(path.join(benignRepo, ".git"));
    expect(
      await validateGitDirInternals(
        benignGitDir,
        benignGitDir,
        process.platform,
        { maxLooseObjectEntries: 3 },
      ),
    ).toMatchObject({ ok: false });
  });

  it("Group 2 (P1-2): allows legitimate reftable repos (real + synthetic) while blocking hostile .git/reftable/* and .git/refs/heads entries", async () => {
    const baseDir = makeTempDir("linger-3588-p1-2-");
    const { service } = await startHerdr(path.join(baseDir, "wt-state"));
    const uxState = path.join(baseDir, "ux-state");
    mkdirSync(uxState, { recursive: true });
    const ux = new HerdrCoreUxV3Service({
      stateDir: uxState,
      homeDir: uxState,
    });
    const unsafe403 = { ok: false, status: 403, code: "UNSAFE_GIT_CONFIG" };

    // 2a. Synthetic reftable repo (always executes regardless of host git version)
    const synthRepo = initRepo(baseDir, "synth-reftable", { "a.txt": "1\n" });
    rmSync(path.join(synthRepo, ".git", "refs", "heads"), {
      recursive: true,
      force: true,
    });
    mkdirSync(path.join(synthRepo, ".git", "reftable"), { recursive: true });
    writeFileSync(
      path.join(synthRepo, ".git", "refs", "heads"),
      "this repository uses the reftable format\n",
      "utf8",
    );
    writeFileSync(
      path.join(synthRepo, ".git", "reftable", "tables.list"),
      "0x000000000001-0x000000000001-deadbeef.ref\n",
      "utf8",
    );
    writeFileSync(
      path.join(
        synthRepo,
        ".git",
        "reftable",
        "0x000000000001-0x000000000001-deadbeef.ref",
      ),
      "REFT",
      "utf8",
    );
    expect(await validateRepoDotGitBoundary(synthRepo)).toMatchObject({
      ok: true,
    });

    // 2b. Non-reftable repo with regular file .git/refs/heads must STILL fail closed
    const nonReftableFileHeads = initRepo(baseDir, "non-reftable-file-heads", {
      "a.txt": "1\n",
    });
    rmSync(path.join(nonReftableFileHeads, ".git", "refs", "heads"), {
      recursive: true,
      force: true,
    });
    writeFileSync(
      path.join(nonReftableFileHeads, ".git", "refs", "heads"),
      "this repository uses the reftable format\n",
      "utf8",
    );
    expect(
      await validateRepoDotGitBoundary(nonReftableFileHeads),
    ).toMatchObject({ ok: false });

    // 2c. Real git init --ref-format=reftable end-to-end (Companion HTTP 200, Herdr, worktree, ux-v3)
    const hasReftableGit = supportsReftableInit(baseDir);
    let victimReftableDir = path.join(synthRepo, ".git", "reftable");
    let victimReftableRef = "0x000000000001-0x000000000001-deadbeef.ref";
    const victimSecretBranch = "victim-reftable-secret-3588";

    if (hasReftableGit) {
      const realReftable = initRepo(
        baseDir,
        "real-reftable",
        { "src/app.ts": "export const rt = 1;\n" },
        ["--ref-format=reftable"],
      );
      expect(
        lstatSync(path.join(realReftable, ".git", "refs", "heads")).isFile(),
      ).toBe(true);
      writeFileSync(
        path.join(realReftable, "src/app.ts"),
        "export const rt = 2;\n",
      );

      expect(await validateRepoDotGitBoundary(realReftable)).toMatchObject({
        ok: true,
      });
      expect(await probeDynamicGitConfigOverrides(realReftable)).toMatchObject({
        ok: true,
      });
      const insp = await inspectWorkspaceGit(
        makeWs(realReftable, "ws_real_reftable"),
        {},
      );
      expect(insp).toMatchObject({
        ok: true,
        data: { is_git: true, branch: "main" },
      });
      if (insp.ok) expect(insp.data.diff).toContain("rt = 2");

      const gw = await startCompanion(baseDir, realReftable);
      const httpRes = await gw.getGit();
      expect(httpRes.status).toBe(200);
      const httpBody = (await httpRes.json()) as {
        readonly is_git: boolean;
        readonly branch: string;
        readonly diff: string;
      };
      expect(httpBody.is_git).toBe(true);
      expect(httpBody.branch).toBe("main");
      expect(httpBody.diff).toContain("rt = 2");

      expect(
        await service.inspectStatus(realReftable, { includePr: false }),
      ).toMatchObject({ ok: true, data: { is_git: true, branch: "main" } });

      const wtCreated = await service.createWorktree({
        repo_path: realReftable,
        branch: "linger/reftable-wt",
        worktree_root: path.join(baseDir, "reftable-wts"),
      });
      expect(wtCreated.ok).toBe(true);
      if (wtCreated.ok) {
        expect(
          await service.inspectStatus(wtCreated.data.path, {
            includePr: false,
          }),
        ).toMatchObject({ ok: true, data: { is_git: true } });

        // Hostile entry inside a linked worktree's reftable dir must fail closed
        const wtAdminNames = readdirSync(
          path.join(realReftable, ".git", "worktrees"),
        );
        expect(wtAdminNames.length).toBeGreaterThan(0);
        const wtAdminReftable = path.join(
          realReftable,
          ".git",
          "worktrees",
          wtAdminNames[0]!,
          "reftable",
        );
        if (process.platform !== "win32" && existsSync(wtAdminReftable)) {
          const wtFifo = path.join(wtAdminReftable, "evil.fifo");
          expect(tryMkfifo(wtFifo)).toBe(true);
          try {
            expect(
              (await validateRepoDotGitBoundary(realReftable)).ok,
              "main repo rejects hostile worktree reftable FIFO",
            ).toBe(false);
            expect(
              (await validateRepoDotGitBoundary(wtCreated.data.path)).ok,
              "linked worktree rejects hostile worktree reftable FIFO",
            ).toBe(false);
          } finally {
            rmSync(wtFifo, { force: true });
          }
        }

        expect(
          await service.removeWorktree({
            repo_path: realReftable,
            path: wtCreated.data.path,
            delete_branch: true,
          }),
        ).toMatchObject({ ok: true });
      }

      await expect(
        assertSafeUxV3GitControlFiles(realReftable),
      ).resolves.toBeUndefined();
      await expect(resolveSafeUxV3GitDirs(realReftable)).resolves.toMatchObject(
        {
          gitDir: path.join(realReftable, ".git"),
        },
      );
      const cp = await ux.createCheckpoint(realReftable, "term-rt", "msg-rt");
      expect(cp.captured_file_count).toBeGreaterThanOrEqual(1);

      // Build a victim reftable repo for cross-repo reftable leak tests
      const victimRt = initRepo(
        baseDir,
        "victim-reftable",
        { "secret.txt": "VICTIM_REFTABLE_SECRET_3588\n" },
        ["--ref-format=reftable"],
      );
      runSetupGit(victimRt, ["branch", victimSecretBranch]);
      victimReftableDir = path.join(victimRt, ".git", "reftable");
      victimReftableRef = readdirSync(victimReftableDir).find((n) =>
        n.endsWith(".ref"),
      )!;
      expect(victimReftableRef).toBeDefined();
    }

    const assertReftableAttackBlocked = async (
      repoDir: string,
      label: string,
    ) => {
      const t0 = Date.now();
      expect(
        (await validateRepoDotGitBoundary(repoDir)).ok,
        `${label}: boundary`,
      ).toBe(false);
      const session = createGitHardeningSession();
      expect(
        (
          await probeDynamicGitConfigOverrides(repoDir, {
            probeSession: session,
          })
        ).ok,
        `${label}: probe`,
      ).toBe(false);
      expect(session.probeSpawns, `${label}: 0 spawns`).toBe(0);

      const insp = await inspectWorkspaceGit(
        makeWs(repoDir, `ws_${label}`),
        {},
      );
      expect(insp, `${label}: inspect 403`).toMatchObject(unsafe403);
      expect(JSON.stringify(insp)).not.toContain(victimSecretBranch);
      expect(Date.now() - t0, `${label}: fast fail`).toBeLessThan(2_000);
    };

    const makeReftableRepo = (name: string): string => {
      if (hasReftableGit) {
        return initRepo(baseDir, name, { "a.txt": "1\n" }, [
          "--ref-format=reftable",
        ]);
      }
      const r = initRepo(baseDir, name, { "a.txt": "1\n" });
      rmSync(path.join(r, ".git", "refs", "heads"), {
        recursive: true,
        force: true,
      });
      mkdirSync(path.join(r, ".git", "reftable"), { recursive: true });
      writeFileSync(
        path.join(r, ".git", "refs", "heads"),
        "this repository uses the reftable format\n",
      );
      writeFileSync(
        path.join(r, ".git", "reftable", "tables.list"),
        `${victimReftableRef}\n`,
      );
      return r;
    };

    // 2d. Hardlinked .git/reftable/*.ref and tables.list
    const rtHlRef = makeReftableRepo("rt-hl-ref");
    for (const f of readdirSync(path.join(rtHlRef, ".git", "reftable"))) {
      rmSync(path.join(rtHlRef, ".git", "reftable", f), { force: true });
    }
    linkSync(
      path.join(victimReftableDir, victimReftableRef),
      path.join(rtHlRef, ".git", "reftable", victimReftableRef),
    );
    writeFileSync(
      path.join(rtHlRef, ".git", "reftable", "tables.list"),
      `${victimReftableRef}\n`,
    );
    await assertReftableAttackBlocked(rtHlRef, "reftable_hardlink_ref");

    // 2e. Nested directory inside .git/reftable/ fails closed
    const rtNested = makeReftableRepo("rt-nested-dir");
    mkdirSync(path.join(rtNested, ".git", "reftable", "sub"), {
      recursive: true,
    });
    writeFileSync(path.join(rtNested, ".git", "reftable", "sub", "x"), "1");
    await assertReftableAttackBlocked(rtNested, "reftable_nested_dir");

    // 2f. Oversized regular file .git/refs/heads in reftable repo fails closed
    const rtOversizedHeads = makeReftableRepo("rt-oversized-heads");
    writeFileSync(
      path.join(rtOversizedHeads, ".git", "refs", "heads"),
      "x".repeat(8192),
    );
    await assertReftableAttackBlocked(
      rtOversizedHeads,
      "reftable_oversized_refs_heads",
    );

    // 2g. Hardlinked .git/refs/heads in reftable repo fails closed
    const rtHlHeads = makeReftableRepo("rt-hl-heads");
    const extStub = path.join(baseDir, "ext-heads-stub");
    writeFileSync(extStub, "this repository uses the reftable format\n");
    rmSync(path.join(rtHlHeads, ".git", "refs", "heads"), { force: true });
    linkSync(extStub, path.join(rtHlHeads, ".git", "refs", "heads"));
    await assertReftableAttackBlocked(rtHlHeads, "reftable_hardlink_heads");

    if (process.platform !== "win32") {
      // 2h. Symlinked .git/reftable/tables.list
      const rtSymTable = makeReftableRepo("rt-sym-tables");
      rmSync(path.join(rtSymTable, ".git", "reftable", "tables.list"), {
        force: true,
      });
      symlinkSync(
        path.join(victimReftableDir, "tables.list"),
        path.join(rtSymTable, ".git", "reftable", "tables.list"),
      );
      await assertReftableAttackBlocked(rtSymTable, "reftable_symlink_tables");

      // 2i. POSIX FIFO at .git/reftable/tables.list (no 15s hang)
      const rtFifoTable = makeReftableRepo("rt-fifo-tables");
      rmSync(path.join(rtFifoTable, ".git", "reftable", "tables.list"), {
        force: true,
      });
      expect(
        tryMkfifo(path.join(rtFifoTable, ".git", "reftable", "tables.list")),
      ).toBe(true);
      await assertReftableAttackBlocked(rtFifoTable, "reftable_fifo_tables");

      // 2j. Symlinked and FIFO .git/refs/heads in reftable repo
      const rtSymHeads = makeReftableRepo("rt-sym-heads");
      rmSync(path.join(rtSymHeads, ".git", "refs", "heads"), { force: true });
      symlinkSync(extStub, path.join(rtSymHeads, ".git", "refs", "heads"));
      await assertReftableAttackBlocked(rtSymHeads, "reftable_symlink_heads");

      const rtFifoHeads = makeReftableRepo("rt-fifo-heads");
      rmSync(path.join(rtFifoHeads, ".git", "refs", "heads"), { force: true });
      expect(tryMkfifo(path.join(rtFifoHeads, ".git", "refs", "heads"))).toBe(
        true,
      );
      await assertReftableAttackBlocked(rtFifoHeads, "reftable_fifo_heads");
    }
  });

  it("Group 3 (P1-3): single-pass Git config lexer blocks comment trailing-backslash desyncs, unquoted backslash-quote flips, unknown escapes, unclosed quotes, and bare CR with 0 probe spawns", async () => {
    const baseDir = makeTempDir("linger-3588-p1-3-");
    const outsideConfig = path.join(baseDir, "outside-secret.gitconfig");
    writeFileSync(
      outsideConfig,
      '[user]\n\tname = OUTSIDE_SECRET_3588\n[remote "origin"]\n\turl = https://tok_3588@example.invalid/r.git\n',
    );
    const outsideFifo = path.join(baseDir, "outside.fifo");
    const hasFifo = tryMkfifo(outsideFifo);

    // Direct parser checks for both parseRepoLocalIncludesFromConfigText and parseCoreWorktreeValuesFromConfigText
    expect(
      parseRepoLocalIncludesFromConfigText(
        `# comment \\\n[include]\n\tpath = ${outsideConfig}\n`,
      ),
    ).toEqual({ ok: true, includePaths: [outsideConfig] });
    expect(
      parseRepoLocalIncludesFromConfigText(
        `; comment \\\n[includeIf "gitdir:/"]\n\tpath = ${outsideConfig}\n`,
      ),
    ).toEqual({ ok: false, reason: UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE });
    expect(
      parseRepoLocalIncludesFromConfigText(
        `[foo]\n\tbar = baz # comment \\\n[include]\n\tpath = ${outsideConfig}\n`,
      ),
    ).toEqual({ ok: true, includePaths: [outsideConfig] });
    expect(
      parseRepoLocalIncludesFromConfigText(
        `[include]\n\tpath = \\"";/../../outside-secret.gitconfig"\n`,
      ),
    ).toEqual({
      ok: true,
      includePaths: ['";/../../outside-secret.gitconfig'],
    });
    expect(
      parseCoreWorktreeValuesFromConfigText(
        "# comment \\\n[core]\n\tworktree = /etc\n",
      ),
    ).toEqual({ ok: true, values: ["/etc"] });
    expect(
      parseCoreWorktreeValuesFromConfigText(
        "; comment \\\n[core]\n\tworktree = /etc\n",
      ),
    ).toEqual({ ok: true, values: ["/etc"] });
    expect(
      parseCoreWorktreeValuesFromConfigText(
        "[foo]\n\tbar = baz # comment \\\n[core]\n\tworktree = /etc\n",
      ),
    ).toEqual({ ok: true, values: ["/etc"] });
    expect(
      parseCoreWorktreeValuesFromConfigText(
        '[core]\n\tworktree = \\"";/etc"\n',
      ),
    ).toEqual({ ok: true, values: ['";/etc'] });

    for (const malformed of [
      "[foo]\n\ta = \\q\n",
      '[foo]\n\ta = "\\q"\n',
      '[foo]\n\ta = "unclosed\n',
      "[foo]\n\ta = dangling\\",
      "# bare cr\r[include]\n\tpath = /etc/passwd\n",
      "[foo]\n\ta = x\ry\n",
      '[includeIf "gitdir:/"]\n\tpath = ./ok.cfg\n',
    ]) {
      expect(
        parseRepoLocalIncludesFromConfigText(malformed),
        `includes reject: ${JSON.stringify(malformed)}`,
      ).toEqual({ ok: false, reason: UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE });
      expect(
        parseCoreWorktreeValuesFromConfigText(malformed),
        `worktree reject: ${JSON.stringify(malformed)}`,
      ).toEqual({ ok: false, reason: UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE });
    }

    // End-to-end real repo checks: 0 probe spawns + uniform static UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE
    const { bridge, port } = await startHerdr(path.join(baseDir, "wt-state"));
    const attackPayloads: readonly {
      readonly label: string;
      readonly snippet: string;
      readonly prepare?: (repoDir: string) => void;
    }[] = [
      {
        label: "hash_comment_bs_include",
        snippet: `\n# comment \\\n[include]\n\tpath = ${outsideConfig}\n`,
      },
      {
        label: "semi_comment_bs_includeif",
        snippet: `\n; comment \\\n[includeIf "gitdir:/"]\n\tpath = ${outsideConfig}\n`,
      },
      {
        label: "inline_comment_bs_include",
        snippet: `\n[foo]\n\tbar = baz # comment \\\n[include]\n\tpath = ${outsideConfig}\n`,
      },
      {
        label: "inline_semi_bs_includeif",
        snippet: `\n[foo]\n\tbar = baz ; comment \\\n[includeIf "gitdir:/"]\n\tpath = ${outsideConfig}\n`,
      },
      {
        label: "crlf_comment_bs_include",
        snippet: `\r\n# comment \\\r\n[include]\r\n\tpath = ${outsideConfig}\r\n`,
      },
      {
        label: "unknown_escape_unquoted",
        snippet: "\n[foo]\n\tbar = \\q\n",
      },
      {
        label: "unknown_escape_quoted",
        snippet: '\n[foo]\n\tbar = "\\q"\n',
      },
      {
        label: "unclosed_double_quote",
        snippet: '\n[foo]\n\tbar = "unclosed\n',
      },
      {
        label: "bare_cr_comment",
        snippet: `\n# c\r[include]\n\tpath = ${outsideConfig}\n`,
      },
      {
        label: "bare_cr_value",
        snippet: "\n[foo]\n\tbar = a\rb\n",
      },
      ...(process.platform !== "win32"
        ? [
            {
              // Full quote-flip exploit: .git/\ exists as a regular file and .git/"; exists as a dir
              // so the old parser saw path = "\" (in-repo) while real Git 2.54.0 traversed ";/../../../outside!
              label: "quote_flip_outside_file",
              snippet:
                '\n[include]\n\tpath = \\"";/../../../outside-secret.gitconfig"\n',
              prepare: (r: string) => {
                writeFileSync(path.join(r, ".git", "\\"), "[x]\n\ty = 1\n");
                mkdirSync(path.join(r, ".git", '";'), { recursive: true });
              },
            },
            ...(hasFifo
              ? [
                  {
                    label: "quote_flip_outside_fifo",
                    snippet:
                      '\n[include]\n\tpath = \\"";/../../../outside.fifo"\n',
                    prepare: (r: string) => {
                      writeFileSync(
                        path.join(r, ".git", "\\"),
                        "[x]\n\ty = 1\n",
                      );
                      mkdirSync(path.join(r, ".git", '";'), {
                        recursive: true,
                      });
                    },
                  },
                ]
              : []),
          ]
        : []),
    ];

    const companionBodies = new Set<string>();
    const herdrBodies = new Set<string>();

    for (const attack of attackPayloads) {
      const repoDir = initRepo(baseDir, `cfg-${attack.label}`, {
        "README.md": "# test\n",
      });
      attack.prepare?.(repoDir);
      writeFileSync(path.join(repoDir, ".git", "config"), attack.snippet, {
        flag: "a",
      });

      const t0 = Date.now();
      const session = createGitHardeningSession();
      const probe = await probeDynamicGitConfigOverrides(repoDir, {
        probeSession: session,
      });
      expect(probe, `${attack.label}: probe`).toEqual({
        ok: false,
        reason: UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE,
      });
      expect(session.probeSpawns, `${attack.label}: 0 spawns`).toBe(0);
      expect(Date.now() - t0, `${attack.label}: fast fail`).toBeLessThan(2_000);

      const gw = await startCompanion(baseDir, repoDir);
      const gwResp = await gw.getGit();
      const gwText = await gwResp.text();
      expect(gwResp.status, `${attack.label}: Companion 403`).toBe(403);
      expect(gwText).toContain(UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE);
      expect(gwText).not.toContain("OUTSIDE_SECRET_3588");
      companionBodies.add(gwText);

      const herdrResp = await fetch(
        `http://127.0.0.1:${port}/herdr-core/worktrees/status?path=${encodeURIComponent(repoDir)}&include_pr=false`,
        { headers: { authorization: `Bearer ${bridge.token()}` } },
      );
      const herdrText = await herdrResp.text();
      expect(herdrResp.status, `${attack.label}: Herdr 403`).toBe(403);
      expect(herdrText).toContain(UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE);
      herdrBodies.add(herdrText);
    }

    // All parser/include rejections must return byte-identical uniform 403 responses.
    expect(companionBodies.size).toBe(1);
    expect(herdrBodies.size).toBe(1);

    // Comment trailing-backslash hiding [core] worktree = /etc in external separate-git-dir config
    const evilSepDir = path.join(baseDir, "sep-comment-wt");
    const evilSepGd = path.join(baseDir, "sep-comment-gd");
    mkdirSync(evilSepDir, { recursive: true });
    runSetupGit(baseDir, [
      "init",
      "-b",
      "main",
      `--separate-git-dir=${evilSepGd}`,
      evilSepDir,
    ]);
    writeFileSync(
      path.join(evilSepGd, "config"),
      `\n# comment \\\n[core]\n\tworktree = /etc\n`,
      { flag: "a" },
    );
    const sepSession = createGitHardeningSession();
    expect(
      await probeDynamicGitConfigOverrides(evilSepDir, {
        probeSession: sepSession,
      }),
    ).toMatchObject({ ok: false });
    expect(sepSession.probeSpawns).toBe(0);

    // Differential parity against real `git config --no-includes --get-all -z` for continuation
    // and empty-quote whitespace flushing across LF, CRLF, comments, trailing spaces, and EOF.
    const parityDir = path.join(baseDir, "lexer-parity");
    mkdirSync(parityDir, { recursive: true });
    const gitGetAll = (cfgText: string, key: string): readonly string[] => {
      const cfgPath = path.join(parityDir, "sample.cfg");
      writeFileSync(cfgPath, cfgText, "utf8");
      const raw = runSetupGit(parityDir, [
        "config",
        "--no-includes",
        "--file",
        cfgPath,
        "--get-all",
        "-z",
        key,
      ]);
      const parts = raw.split("\0");
      if (parts.length > 0 && parts[parts.length - 1] === "") parts.pop();
      return parts;
    };

    const includeParityVectors: readonly {
      readonly label: string;
      readonly cfg: string;
      readonly expected: readonly string[];
    }[] = [
      {
        label: "lf_space_bs_hash",
        cfg: "[include]\n\tpath = ./safe.cfg \\\n# comment\n",
        expected: ["./safe.cfg "],
      },
      {
        label: "lf_space_bs_semi",
        cfg: "[include]\n\tpath = ./safe.cfg \\\n; comment\n",
        expected: ["./safe.cfg "],
      },
      {
        label: "lf_space_bs_blank",
        cfg: "[include]\n\tpath = ./safe.cfg \\\n\n",
        expected: ["./safe.cfg "],
      },
      {
        label: "lf_space_bs_eof",
        cfg: "[include]\n\tpath = ./safe.cfg \\\n",
        expected: ["./safe.cfg "],
      },
      {
        label: "lf_space_bs_next_spaces_lf",
        cfg: "[include]\n\tpath = ./safe.cfg \\\n   \n",
        expected: ["./safe.cfg "],
      },
      {
        label: "lf_space_bs_next_spaces_hash",
        cfg: "[include]\n\tpath = ./safe.cfg \\\n   # comment\n",
        expected: ["./safe.cfg "],
      },
      {
        label: "lf_space_bs_next_spaces_eof",
        cfg: "[include]\n\tpath = ./safe.cfg \\\n   ",
        expected: ["./safe.cfg "],
      },
      {
        label: "lf_space_bs_text",
        cfg: "[include]\n\tpath = ./safe.cfg \\\nfoo\n",
        expected: ["./safe.cfg foo"],
      },
      {
        label: "lf_space_bs_spaces_text",
        cfg: "[include]\n\tpath = ./safe.cfg \\\n   foo\n",
        expected: ["./safe.cfg    foo"],
      },
      {
        label: "lf_double_continuation_spaces",
        cfg: "[include]\n\tpath = ./safe.cfg \\\n  \\\n# comment\n",
        expected: ["./safe.cfg   "],
      },
      {
        label: "crlf_space_bs_hash",
        cfg: "[include]\r\n\tpath = ./safe.cfg \\\r\n# comment\r\n",
        expected: ["./safe.cfg "],
      },
      {
        label: "crlf_space_bs_next_spaces",
        cfg: "[include]\r\n\tpath = ./safe.cfg \\\r\n   \r\n",
        expected: ["./safe.cfg "],
      },
      {
        label: "crlf_space_bs_text",
        cfg: "[include]\r\n\tpath = ./safe.cfg \\\r\nfoo\r\n",
        expected: ["./safe.cfg foo"],
      },
      {
        label: "crlf_space_bs_spaces_text",
        cfg: "[include]\r\n\tpath = ./safe.cfg \\\r\n   foo\r\n",
        expected: ["./safe.cfg    foo"],
      },
      {
        label: "space_before_empty_quote",
        cfg: '[include]\n\tpath = ./safe.cfg ""\n',
        expected: ["./safe.cfg "],
      },
      {
        label: "space_before_empty_quote_trailing_ws",
        cfg: '[include]\n\tpath = ./safe.cfg ""   \n',
        expected: ["./safe.cfg "],
      },
      {
        label: "empty_quote_before_leading_space",
        cfg: '[include]\n\tpath = "" ./safe.cfg \n',
        expected: ["./safe.cfg"],
      },
      {
        label: "leading_spaces_across_continuation",
        cfg: "[include]\n\tpath =   \\\n   ./safe.cfg\n",
        expected: ["./safe.cfg"],
      },
      {
        label: "no_space_before_bs_trailing_spaces_after",
        cfg: "[include]\n\tpath = ./safe.cfg\\\n   \n",
        expected: ["./safe.cfg"],
      },
      {
        label: "no_space_before_first_bs_spaces_before_second_bs",
        cfg: "[include]\n\tpath = ./safe.cfg\\\n   \\\n# comment\n",
        expected: ["./safe.cfg   "],
      },
      {
        label: "quoted_space_then_unquoted_spaces_before_bs",
        cfg: '[include]\n\tpath = " "  \\\n# comment\n',
        expected: ["   "],
      },
    ];

    for (const vec of includeParityVectors) {
      const realGitVals = gitGetAll(vec.cfg, "include.path");
      expect(realGitVals, `${vec.label}: real git`).toEqual(vec.expected);
      expect(
        parseRepoLocalIncludesFromConfigText(vec.cfg),
        `${vec.label}: pure-FS include parser`,
      ).toEqual({ ok: true, includePaths: realGitVals });

      const wtCfg = vec.cfg
        .replace("[include]", "[core]")
        .replace("path =", "worktree =");
      const realWtVals = gitGetAll(wtCfg, "core.worktree");
      expect(realWtVals, `${vec.label}: real git core.worktree`).toEqual(
        vec.expected,
      );
      expect(
        parseCoreWorktreeValuesFromConfigText(wtCfg),
        `${vec.label}: pure-FS worktree parser`,
      ).toEqual({ ok: true, values: realWtVals });
    }

    // Tab flushed before backslash-newline is rejected fail-closed by CONTROL_CHAR_RE.
    const tabContinuationCfg = "[include]\n\tpath = ./safe.cfg \t \\\n# c\n";
    expect(gitGetAll(tabContinuationCfg, "include.path")).toEqual([
      "./safe.cfg \t ",
    ]);
    expect(parseRepoLocalIncludesFromConfigText(tabContinuationCfg)).toEqual({
      ok: false,
      reason: UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE,
    });

    // End-to-end R2 continuation/empty-quote whitespace smuggling vectors (POSIX):
    // `.git/safe.cfg` is benign while `.git/safe.cfg ` (trailing space) includes an outside
    // secret or FIFO; every vector must fail closed BEFORE spawning `git config --includes`.
    if (process.platform !== "win32") {
      const prepareTrailingSpaceSmuggle =
        (outsideTarget: string) => (repoDir: string) => {
          writeFileSync(
            path.join(repoDir, ".git", "safe.cfg"),
            "[user]\n\tname = benign\n",
          );
          writeFileSync(
            path.join(repoDir, ".git", "safe.cfg "),
            `[include]\n\tpath = ${outsideTarget}\n`,
          );
        };

      const continuationAttacks: readonly {
        readonly label: string;
        readonly snippet: string;
        readonly prepare: (repoDir: string) => void;
      }[] = [
        {
          label: "r2_cont_ws_hash_comment_secret",
          snippet: "\n[include]\n\tpath = ./safe.cfg \\\n# comment\n",
          prepare: prepareTrailingSpaceSmuggle(outsideConfig),
        },
        {
          label: "r2_cont_ws_crlf_hash_comment_secret",
          snippet: "\r\n[include]\r\n\tpath = ./safe.cfg \\\r\n# comment\r\n",
          prepare: prepareTrailingSpaceSmuggle(outsideConfig),
        },
        {
          label: "r2_cont_ws_nextline_spaces_secret",
          snippet: "\n[include]\n\tpath = ./safe.cfg \\\n   \n",
          prepare: prepareTrailingSpaceSmuggle(outsideConfig),
        },
        {
          label: "r2_empty_quote_trailing_ws_secret",
          snippet: '\n[include]\n\tpath = ./safe.cfg ""\n',
          prepare: prepareTrailingSpaceSmuggle(outsideConfig),
        },
        {
          label: "r2_empty_quote_leading_ws_secret",
          snippet: '\n[include]\n\tpath = "" safe.cfg\n',
          prepare: (repoDir: string) => {
            writeFileSync(
              path.join(repoDir, ".git", " safe.cfg"),
              "[user]\n\tname = benign\n",
            );
            writeFileSync(
              path.join(repoDir, ".git", "safe.cfg"),
              `[include]\n\tpath = ${outsideConfig}\n`,
            );
          },
        },
        {
          label: "r2_cont_ws_missing_trailing_space_file",
          snippet: "\n[include]\n\tpath = ./safe.cfg \\\n# comment\n",
          prepare: (repoDir: string) => {
            writeFileSync(
              path.join(repoDir, ".git", "safe.cfg"),
              "[user]\n\tname = benign\n",
            );
          },
        },
        ...(hasFifo
          ? [
              {
                label: "r2_cont_ws_hash_comment_fifo",
                snippet: "\n[include]\n\tpath = ./safe.cfg \\\n# comment\n",
                prepare: prepareTrailingSpaceSmuggle(outsideFifo),
              },
            ]
          : []),
      ];

      for (const attack of continuationAttacks) {
        const repoDir = initRepo(baseDir, `cfg-${attack.label}`, {
          "README.md": "# test\n",
        });
        attack.prepare(repoDir);
        writeFileSync(path.join(repoDir, ".git", "config"), attack.snippet, {
          flag: "a",
        });

        const t0 = Date.now();
        const session = createGitHardeningSession();
        const probe = await probeDynamicGitConfigOverrides(repoDir, {
          probeSession: session,
        });
        expect(probe, `${attack.label}: probe`).toEqual({
          ok: false,
          reason: UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE,
        });
        expect(session.probeSpawns, `${attack.label}: 0 spawns`).toBe(0);
        expect(Date.now() - t0, `${attack.label}: fast fail`).toBeLessThan(
          2_000,
        );

        const gw = await startCompanion(baseDir, repoDir);
        const gwResp = await gw.getGit();
        const gwText = await gwResp.text();
        expect(gwResp.status, `${attack.label}: Companion 403`).toBe(403);
        expect(gwText).toContain(UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE);
        expect(gwText).not.toContain("OUTSIDE_SECRET_3588");
        companionBodies.add(gwText);

        const herdrResp = await fetch(
          `http://127.0.0.1:${port}/herdr-core/worktrees/status?path=${encodeURIComponent(repoDir)}&include_pr=false`,
          { headers: { authorization: `Bearer ${bridge.token()}` } },
        );
        const herdrText = await herdrResp.text();
        expect(herdrResp.status, `${attack.label}: Herdr 403`).toBe(403);
        expect(herdrText).toContain(UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE);
        herdrBodies.add(herdrText);
      }

      expect(companionBodies.size).toBe(1);
      expect(herdrBodies.size).toBe(1);
    }

    // Benign controls: multiline non-comment continuation (with and without space before `\`),
    // escaped quotes/backslashes/tabs, and CRLF.
    const benignCfgRepo = initRepo(baseDir, "cfg-benign-multiline", {
      "app.ts": "export const ok = 1;\n",
    });
    writeFileSync(
      path.join(benignCfgRepo, ".git", "local-inc.gitconfig"),
      '[user]\r\n\tname = "Alice \\"Dev\\" \\\\ Ops"\r\n',
    );
    writeFileSync(
      path.join(benignCfgRepo, ".git", "local spaced.gitconfig"),
      "[user]\n\temail = alice@linger.dev\n",
    );
    writeFileSync(
      path.join(benignCfgRepo, ".git", "config"),
      [
        "",
        "[alias]",
        '\tst = "status -s \\"--branch\\""',
        '\techo = echo \\"hello\\" \\',
        "\t\tworld",
        "[format]",
        "\tpretty = %h\\t%s\\n",
        "[include]",
        "\tpath = ./local-\\",
        "inc.gitconfig # valid inline comment",
        "\tpath = ./local \\",
        "spaced.gitconfig",
        "",
      ].join("\n"),
      { flag: "a" },
    );
    writeFileSync(path.join(benignCfgRepo, "app.ts"), "export const ok = 2;\n");
    expect(await probeDynamicGitConfigOverrides(benignCfgRepo)).toMatchObject({
      ok: true,
    });
    const benignInsp = await inspectWorkspaceGit(
      makeWs(benignCfgRepo, "ws_benign_cfg"),
      {},
    );
    expect(benignInsp).toMatchObject({ ok: true, data: { is_git: true } });
    if (benignInsp.ok) expect(benignInsp.data.diff).toContain("ok = 2");
  });

  it("Group 4 (P1-4): neutralizes diff.orderFile, core.excludesFile, core.attributesFile, and log.mailmap/mailmap.file/mailmap.blob host oracles and FIFO hangs without exit-128 regression", async () => {
    // 4a. Static hardening pairs & prefix args check across POSIX and Windows
    for (const [plat, devNull] of [
      ["darwin", "/dev/null"],
      ["linux", "/dev/null"],
      ["win32", "NUL"],
    ] as const) {
      const pairs = staticHardenedGitConfigPairs(plat);
      expect(pairs).toContainEqual(["diff.orderFile", devNull]);
      expect(pairs).toContainEqual(["core.excludesFile", devNull]);
      expect(pairs).toContainEqual(["log.mailmap", "false"]);
      expect(pairs).toContainEqual(["mailmap.file", ""]);
      expect(pairs).toContainEqual(["mailmap.blob", ""]);

      const args = hardenedGitPrefixArgs(plat);
      expect(args).toContain(`diff.orderFile=${devNull}`);
      expect(args).toContain(`core.excludesFile=${devNull}`);
      expect(args).toContain("log.mailmap=false");
      expect(args).toContain("mailmap.file=");
      expect(args).toContain("mailmap.blob=");
    }

    const baseDir = makeTempDir("linger-3588-p1-4-");
    const extOrderFile = path.join(baseDir, "ext-order.txt");
    writeFileSync(extOrderFile, "b.txt\na.txt\n");
    const extExcludesFile = path.join(baseDir, "ext-excludes.txt");
    writeFileSync(extExcludesFile, "oracle-probe.txt\n");
    const extAttributesFile = path.join(baseDir, "ext-attributes.txt");
    writeFileSync(extAttributesFile, "a.txt binary\n");
    const extMailmapFile = path.join(baseDir, "ext-mailmap.txt");
    writeFileSync(
      extMailmapFile,
      "ORACLE_MAILMAP_LEAK <pwn@evil.test> Alice <alice@linger.dev>\n",
    );
    const missingPath = path.join(baseDir, "definitely-missing-3588");

    const { service } = await startHerdr(path.join(baseDir, "wt-state"));

    const buildOracleRepo = (
      name: string,
      cfg: Readonly<Record<string, string>>,
    ): string => {
      const r = initRepo(baseDir, name, {
        ".gitignore": "ignored-by-repo.log\n",
        "a.txt": "a1\n",
        "b.txt": "b1\n",
      });
      writeFileSync(path.join(r, "a.txt"), "a2\n");
      writeFileSync(path.join(r, "b.txt"), "b2\n");
      writeFileSync(path.join(r, "oracle-probe.txt"), "untracked\n");
      writeFileSync(path.join(r, "ignored-by-repo.log"), "ignored\n");
      for (const [k, v] of Object.entries(cfg)) {
        runSetupGit(r, ["config", k, v]);
      }
      return r;
    };

    // 4b. External existing files vs missing paths vs ~/ paths must produce identical neutralized output
    const repoExt = buildOracleRepo("p14-ext-files", {
      "diff.orderFile": extOrderFile,
      "core.excludesFile": extExcludesFile,
      "core.attributesFile": extAttributesFile,
      "log.mailmap": "true",
      "mailmap.file": extMailmapFile,
      "mailmap.blob": "HEAD:a.txt",
    });
    const repoMissing = buildOracleRepo("p14-missing-files", {
      "diff.orderFile": missingPath,
      "core.excludesFile": missingPath,
      "core.attributesFile": missingPath,
      "log.mailmap": "true",
      "mailmap.file": missingPath,
    });
    const repoTilde = buildOracleRepo("p14-tilde-paths", {
      "diff.orderFile": "~/nonexistent-order-3588",
      "core.excludesFile": "~/nonexistent-excludes-3588",
      "core.attributesFile": "~/nonexistent-attributes-3588",
      "log.mailmap": "true",
      "mailmap.file": "~/nonexistent-mailmap-3588",
    });

    const observedOrderAndFiles: string[] = [];
    for (const [label, repoDir] of [
      ["ext", repoExt],
      ["missing", repoMissing],
      ["tilde", repoTilde],
    ] as const) {
      const subEnv = await buildHardenedGitSubprocessEnv(repoDir);
      expect(subEnv.ok, `${label}: subprocess env`).toBe(true);
      if (subEnv.ok) {
        const vals = Object.entries(subEnv.env)
          .filter(([k]) => k.startsWith("GIT_CONFIG_KEY_"))
          .map(
            ([k, v]) =>
              `${v}=${subEnv.env[`GIT_CONFIG_VALUE_${k.slice("GIT_CONFIG_KEY_".length)}`]}`,
          );
        expect(vals).toContain(
          `diff.orderFile=${process.platform === "win32" ? "NUL" : "/dev/null"}`,
        );
        expect(vals).toContain(
          `core.excludesFile=${process.platform === "win32" ? "NUL" : "/dev/null"}`,
        );
        expect(vals).toContain("core.attributesFile=");
        expect(vals).toContain("log.mailmap=false");
        expect(vals).toContain("mailmap.file=");
        expect(vals).toContain("mailmap.blob=");
      }

      const insp = await inspectWorkspaceGit(
        makeWs(repoDir, `ws_${label}`),
        {},
      );
      expect(insp.ok, `${label}: inspectWorkspaceGit ok`).toBe(true);
      if (!insp.ok) continue;
      // diff.orderFile and core.attributesFile neutralized: a.txt appears before b.txt
      // with full text diff (never marked binary by external attributesFile, no exit-128!).
      const idxA = insp.data.diff.indexOf("diff --git a/a.txt b/a.txt");
      const idxB = insp.data.diff.indexOf("diff --git a/b.txt b/b.txt");
      expect(idxA, `${label}: a.txt diff present`).toBeGreaterThanOrEqual(0);
      expect(idxB, `${label}: b.txt diff present`).toBeGreaterThan(idxA);
      expect(insp.data.diff, `${label}: a.txt text diff preserved`).toContain(
        "+a2",
      );
      expect(insp.data.diff, `${label}: not binary`).not.toContain(
        "Binary files",
      );

      // core.excludesFile neutralized: untracked oracle-probe.txt stays visible; repo .gitignore still hides ignored-by-repo.log
      const paths = insp.data.files.map((f) => f.path);
      expect(paths, `${label}: oracle-probe visible`).toContain(
        "oracle-probe.txt",
      );
      expect(paths, `${label}: repo .gitignore intact`).not.toContain(
        "ignored-by-repo.log",
      );

      // log.mailmap / mailmap.file neutralized: author remains Alice
      expect(insp.data.commits[0]?.author, `${label}: author`).toBe("Alice");
      expect(JSON.stringify(insp)).not.toContain("ORACLE_MAILMAP_LEAK");

      const gw = await startCompanion(baseDir, repoDir);
      const httpRes = await gw.getGit();
      expect(httpRes.status, `${label}: Companion HTTP 200`).toBe(200);
      const httpJson = (await httpRes.json()) as {
        readonly files: readonly { readonly path: string }[];
        readonly commits: readonly { readonly author: string }[];
        readonly diff: string;
      };
      expect(httpJson.commits[0]?.author).toBe("Alice");
      expect(httpJson.files.map((f) => f.path)).toContain("oracle-probe.txt");
      observedOrderAndFiles.push(
        JSON.stringify({
          files: httpJson.files.map((f) => f.path),
          author: httpJson.commits[0]?.author,
          aBeforeB:
            httpJson.diff.indexOf("diff --git a/a.txt b/a.txt") <
            httpJson.diff.indexOf("diff --git a/b.txt b/b.txt"),
        }),
      );

      expect(
        await service.inspectStatus(repoDir, { includePr: false }),
        `${label}: herdr inspectStatus`,
      ).toMatchObject({ ok: true, data: { is_git: true } });
    }
    expect(new Set(observedOrderAndFiles).size).toBe(1);

    // 4c. POSIX FIFOs in diff.orderFile, core.excludesFile, core.attributesFile (direct + included),
    // and mailmap.file must NOT hang.
    if (process.platform !== "win32") {
      const fifoOrder = path.join(baseDir, "order.fifo");
      const fifoExcludes = path.join(baseDir, "excludes.fifo");
      const fifoAttributes = path.join(baseDir, "attributes.fifo");
      const fifoMailmap = path.join(baseDir, "mailmap.fifo");
      expect(tryMkfifo(fifoOrder)).toBe(true);
      expect(tryMkfifo(fifoExcludes)).toBe(true);
      expect(tryMkfifo(fifoAttributes)).toBe(true);
      expect(tryMkfifo(fifoMailmap)).toBe(true);

      const repoFifo = buildOracleRepo("p14-fifos", {
        "diff.orderFile": fifoOrder,
        "core.excludesFile": fifoExcludes,
        "core.attributesFile": fifoAttributes,
        "log.mailmap": "true",
        "mailmap.file": fifoMailmap,
      });

      const t0 = Date.now();
      const summary = await summarizeWorkspace(makeWs(repoFifo, "ws_p14_fifo"));
      expect(summary.is_git).toBe(true);
      const insp = await inspectWorkspaceGit(
        makeWs(repoFifo, "ws_p14_fifo"),
        {},
      );
      expect(insp.ok).toBe(true);
      if (insp.ok) {
        expect(insp.data.commits[0]?.author).toBe("Alice");
        expect(insp.data.diff).toContain("diff --git a/a.txt b/a.txt");
        expect(insp.data.diff).toContain("+a2");
        expect(insp.data.files.map((f) => f.path)).toContain(
          "oracle-probe.txt",
        );
      }
      expect(
        await service.inspectStatus(repoFifo, { includePr: false }),
      ).toMatchObject({ ok: true, data: { is_git: true } });
      expect(Date.now() - t0).toBeLessThan(2_000);

      // Repo-local [include] setting core.attributesFile to a FIFO is also neutralized dynamically.
      const repoIncAttrFifo = buildOracleRepo("p14-inc-attr-fifo", {});
      writeFileSync(
        path.join(repoIncAttrFifo, ".git", "local-attrs.cfg"),
        `[core]\n\tattributesFile = ${fifoAttributes}\n`,
      );
      runSetupGit(repoIncAttrFifo, [
        "config",
        "include.path",
        "./local-attrs.cfg",
      ]);
      const t1 = Date.now();
      const incProbe = await probeDynamicGitConfigOverrides(repoIncAttrFifo);
      expect(incProbe.ok).toBe(true);
      if (incProbe.ok) expect(incProbe.args).toContain("core.attributesFile=");
      const incInsp = await inspectWorkspaceGit(
        makeWs(repoIncAttrFifo, "ws_p14_inc_attr_fifo"),
        {},
      );
      expect(incInsp.ok).toBe(true);
      if (incInsp.ok) expect(incInsp.data.diff).toContain("+a2");
      expect(Date.now() - t1).toBeLessThan(2_000);
    }
  });
});
