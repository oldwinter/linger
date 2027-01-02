import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  linkSync,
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
import { pathToFileURL } from "node:url";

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
  probeDynamicGitConfigOverrides,
  validateRepoDotGitBoundary,
} from "./git-hardening.js";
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
      GIT_AUTHOR_NAME: "Security Tester",
      GIT_AUTHOR_EMAIL: "tester@linger.dev",
      GIT_COMMITTER_NAME: "Security Tester",
      GIT_COMMITTER_EMAIL: "tester@linger.dev",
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
  separateGitDir?: string,
): string {
  const repoDir = path.join(baseDir, name);
  mkdirSync(separateGitDir ? baseDir : repoDir, { recursive: true });
  runSetupGit(
    separateGitDir ? baseDir : repoDir,
    separateGitDir
      ? ["init", "-b", "main", `--separate-git-dir=${separateGitDir}`, repoDir]
      : ["init", "-b", "main"],
  );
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

describe("Issue #3514 P1-1/P1-2/P1-3: .git/worktrees symlinks, alternates/sub-entry leaks, and include/config oracle", () => {
  const cleanups: (() => Promise<void> | void)[] = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn();
    }
  });

  function makeTempDir(prefix = "linger-3514-"): string {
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
      getHostName: () => "Host3514",
      getTlsFingerprint: () => "",
      getTenantId: () => "tenant_3514",
      mintDeviceSession: async () => ({
        sessionCookie: "sess_3514",
        sessionMode: "dedicated",
        tenantId: "tenant_3514",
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
      getHostName: () => "Host3514",
      desktopVersion: "0.17.0",
      hostname: "host-3514.local",
      getAddresses: () => ({
        lan: ["127.0.0.1"],
        tailscale: [],
        allIps: ["127.0.0.1"],
      }),
      getTeamHubBaseUrl: () => `http://127.0.0.1:${upstreamPort}`,
      getDocumentRuntimeUrl: () => `http://127.0.0.1:${upstreamPort}`,
      getStatusSnapshot: () => ({
        computer_id: "comp_3514",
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

  it("Group 1 (P1-1): blocks .git/worktrees symlink, inner-gd worktrees symlink, child symlink, hardlinked admin file, and forged gitdir without deleting victim worktree or branch", async () => {
    if (process.platform === "win32") return;
    const baseDir = makeTempDir("linger-3514-p1-1-");
    const victimRepo = initRepo(baseDir, "victim", {
      "secret.txt": "VICTIM_WT_SECRET_3514\n",
    });
    const victimBranch = "linger/victim-secret-wt";
    const victimWtRaw = path.join(baseDir, "victim-wt");
    runSetupGit(victimRepo, [
      "worktree",
      "add",
      "-b",
      victimBranch,
      victimWtRaw,
    ]);
    const victimWt = realpathSync.native(victimWtRaw);
    const victimWtName = readdirSync(
      path.join(victimRepo, ".git", "worktrees"),
    )[0]!;

    const { service } = await startHerdr(path.join(baseDir, "wt-state"));
    const unsafe403 = { ok: false, status: 403, code: "UNSAFE_GIT_CONFIG" };

    const assertP11Blocked = async (
      wsDir: string,
      label: string,
      expectBoundaryReject: boolean,
    ) => {
      if (expectBoundaryReject) {
        expect(
          await validateRepoDotGitBoundary(wsDir),
          `${label}: boundary`,
        ).toMatchObject({ ok: false });
        const session = createGitHardeningSession();
        expect(
          await probeDynamicGitConfigOverrides(wsDir, {
            probeSession: session,
          }),
          `${label}: probe`,
        ).toMatchObject({ ok: false });
        expect(session.probeSpawns, `${label}: 0 git spawns`).toBe(0);
      }

      expect(
        await service.listWorktrees(wsDir),
        `${label}: listWorktrees`,
      ).toMatchObject(unsafe403);
      if (expectBoundaryReject) {
        expect(
          await service.createWorktree({
            repo_path: wsDir,
            branch: `linger/pwn-${label}`,
            worktree_root: path.join(baseDir, `evil-wt-${label}`),
          }),
          `${label}: createWorktree`,
        ).toMatchObject(unsafe403);
      }
      for (const opts of [
        { force: true, delete_branch: false },
        { force: false, delete_branch: true },
        { force: true, delete_branch: true },
      ]) {
        expect(
          await service.removeWorktree({
            repo_path: wsDir,
            path: victimWt,
            ...opts,
          }),
          `${label}: removeWorktree ${JSON.stringify(opts)}`,
        ).toMatchObject(unsafe403);
      }

      // Victim worktree directory and victim branch remain 100% untouched on disk.
      expect(existsSync(victimWt), `${label}: victimWt exists`).toBe(true);
      expect(
        existsSync(path.join(victimWt, "secret.txt")),
        `${label}: victim file exists`,
      ).toBe(true);
      const branches = runSetupGit(victimRepo, ["branch", "--list"]);
      expect(branches, `${label}: victim branch intact`).toContain(
        victimBranch,
      );
      const wtList = runSetupGit(victimRepo, [
        "worktree",
        "list",
        "--porcelain",
      ]);
      expect(wtList).not.toContain(`pwn-${label}`);
    };

    // 1a. Normal .git/ directory with .git/worktrees -> victim/.git/worktrees
    const wsNormalSym = initRepo(baseDir, "ws-normal-wt-sym", {
      "a.txt": "ok\n",
    });
    symlinkSync(
      path.join(victimRepo, ".git", "worktrees"),
      path.join(wsNormalSym, ".git", "worktrees"),
    );
    await assertP11Blocked(wsNormalSym, "normal_worktrees_sym", true);

    // 1b. In-workspace gitdir: ./inner-gd with inner-gd/worktrees -> victim/.git/worktrees
    const wsInner = path.join(baseDir, "ws-inner-gd");
    const innerGd = path.join(wsInner, "inner-gd");
    mkdirSync(wsInner, { recursive: true });
    runSetupGit(baseDir, [
      "init",
      "-b",
      "main",
      `--separate-git-dir=${innerGd}`,
      wsInner,
    ]);
    runSetupGit(wsInner, ["config", "commit.gpgsign", "false"]);
    writeFileSync(path.join(wsInner, "a.txt"), "ok\n");
    runSetupGit(wsInner, ["add", "a.txt"]);
    runSetupGit(wsInner, ["commit", "-m", "init"]);
    writeFileSync(path.join(wsInner, ".git"), "gitdir: ./inner-gd\n");
    symlinkSync(
      path.join(victimRepo, ".git", "worktrees"),
      path.join(innerGd, "worktrees"),
    );
    await assertP11Blocked(
      realpathSync.native(wsInner),
      "inner_gd_worktrees_sym",
      true,
    );

    // 1c. Real .git/worktrees directory containing a symlink child entry
    const wsChildSym = initRepo(baseDir, "ws-child-wt-sym", {
      "a.txt": "ok\n",
    });
    mkdirSync(path.join(wsChildSym, ".git", "worktrees"), { recursive: true });
    symlinkSync(
      path.join(victimRepo, ".git", "worktrees", victimWtName),
      path.join(wsChildSym, ".git", "worktrees", "pwn-child"),
    );
    await assertP11Blocked(wsChildSym, "child_worktree_sym", true);

    // 1d. Hardlinked admin gitdir file inside .git/worktrees/<name>
    const wsHardlinkAdmin = initRepo(baseDir, "ws-hl-admin", {
      "a.txt": "ok\n",
    });
    const hlAdminDir = path.join(
      wsHardlinkAdmin,
      ".git",
      "worktrees",
      "pwn-hl",
    );
    mkdirSync(hlAdminDir, { recursive: true });
    linkSync(
      path.join(victimRepo, ".git", "worktrees", victimWtName, "gitdir"),
      path.join(hlAdminDir, "gitdir"),
    );
    writeFileSync(path.join(hlAdminDir, "commondir"), "../..\n");
    writeFileSync(path.join(hlAdminDir, "HEAD"), `ref: refs/heads/main\n`);
    await assertP11Blocked(wsHardlinkAdmin, "hardlink_admin_gitdir", true);

    // 1e. Zero-symlink, zero-hardlink forged admin entry pointing to victimWt/.git
    const wsForged = initRepo(baseDir, "ws-forged-admin", { "a.txt": "ok\n" });
    const forgedDir = path.join(wsForged, ".git", "worktrees", "pwn-forged");
    mkdirSync(forgedDir, { recursive: true });
    writeFileSync(
      path.join(forgedDir, "gitdir"),
      `${path.join(victimWt, ".git")}\n`,
    );
    writeFileSync(path.join(forgedDir, "commondir"), "../..\n");
    writeFileSync(
      path.join(forgedDir, "HEAD"),
      `ref: refs/heads/${victimBranch}\n`,
    );
    await assertP11Blocked(wsForged, "forged_admin_gitdir", false);
  });

  it("Group 2 (P1-2): blocks zero-symlink objects/info/alternates and .git sub-entry symlinks/hardlinks across all Git and ux-v3 surfaces", async () => {
    const baseDir = makeTempDir("linger-3514-p1-2-");
    const victimRepo = initRepo(baseDir, "victim", {
      "vault.txt": "VICTIM_BASE_3514\n",
    });
    writeFileSync(path.join(victimRepo, "vault.txt"), "VICTIM_COMMIT_3514\n");
    runSetupGit(victimRepo, ["add", "vault.txt"]);
    runSetupGit(victimRepo, ["commit", "-m", "VICTIM_SECRET_SUBJECT_3514"]);
    const victimHeadOid = runSetupGit(victimRepo, ["rev-parse", "HEAD"]).trim();
    runSetupGit(victimRepo, ["gc"]);
    runSetupGit(victimRepo, ["pack-refs", "--all"]);
    writeFileSync(path.join(victimRepo, "vault.txt"), "VICTIM_STAGED_3514\n");
    runSetupGit(victimRepo, ["add", "vault.txt"]);

    const needles = [
      "VICTIM_COMMIT_3514",
      "VICTIM_SECRET_SUBJECT_3514",
      "VICTIM_STAGED_3514",
      victimHeadOid,
    ];
    const unsafe403 = { ok: false, status: 403, code: "UNSAFE_GIT_CONFIG" };
    const { service } = await startHerdr(path.join(baseDir, "wt-state"));

    const assertBlockedEverywhere = async (wsDir: string, label: string) => {
      const boundary = await validateRepoDotGitBoundary(wsDir);
      expect(boundary.ok, `${label}: validateRepoDotGitBoundary`).toBe(false);

      const session = createGitHardeningSession();
      const probe = await probeDynamicGitConfigOverrides(wsDir, {
        probeSession: session,
      });
      expect(probe.ok, `${label}: probe`).toBe(false);
      expect(session.probeSpawns, `${label}: 0 git spawns`).toBe(0);

      const ws = makeWs(wsDir, `ws_${label}`);
      expect((await summarizeWorkspace(ws)).is_git, `${label}: summary`).toBe(
        false,
      );
      for (const staged of [false, true]) {
        const insp = await inspectWorkspaceGit(ws, { staged });
        expect(insp, `${label}: inspect staged=${staged}`).toMatchObject(
          unsafe403,
        );
        const raw = JSON.stringify(insp);
        for (const needle of needles) {
          expect(raw, `${label}: leak check`).not.toContain(needle);
        }
      }

      expect(
        await service.inspectStatus(wsDir, { includePr: false }),
        `${label}: inspectStatus`,
      ).toMatchObject(unsafe403);

      const uxState = path.join(baseDir, `ux-${label}-${cleanups.length}`);
      mkdirSync(uxState, { recursive: true });
      const ux = new HerdrCoreUxV3Service({
        stateDir: uxState,
        homeDir: uxState,
      });
      await expect(
        assertSafeUxV3GitControlFiles(wsDir),
        `${label}: assertSafeUxV3GitControlFiles`,
      ).rejects.toThrow();
      await expect(
        resolveSafeUxV3GitDirs(wsDir),
        `${label}: resolveSafeUxV3GitDirs`,
      ).rejects.toThrow();
      await expect(
        ux.checkLanded(wsDir, "main", "main"),
        `${label}: ux.checkLanded`,
      ).rejects.toThrow();
      await expect(
        ux.createCheckpoint(wsDir, "t1", "m1"),
        `${label}: ux.createCheckpoint`,
      ).rejects.toThrow();
    };

    // 2a. Zero-symlink plain regular .git/objects/info/alternates (absolute)
    const wsAltAbs = initRepo(baseDir, "ws-alt-abs", { "a.txt": "1\n" });
    mkdirSync(path.join(wsAltAbs, ".git", "objects", "info"), {
      recursive: true,
    });
    writeFileSync(
      path.join(wsAltAbs, ".git", "objects", "info", "alternates"),
      `${path.join(victimRepo, ".git", "objects")}\n`,
    );
    await assertBlockedEverywhere(wsAltAbs, "alternates_abs");

    // 2b. Zero-symlink plain regular .git/objects/info/alternates (relative)
    const wsAltRel = initRepo(baseDir, "ws-alt-rel", { "a.txt": "1\n" });
    mkdirSync(path.join(wsAltRel, ".git", "objects", "info"), {
      recursive: true,
    });
    writeFileSync(
      path.join(wsAltRel, ".git", "objects", "info", "alternates"),
      "../../../victim/.git/objects\n",
    );
    await assertBlockedEverywhere(wsAltRel, "alternates_rel");

    // 2c. Plain regular .git/objects/info/http-alternates
    const wsHttpAlt = initRepo(baseDir, "ws-http-alt", { "a.txt": "1\n" });
    mkdirSync(path.join(wsHttpAlt, ".git", "objects", "info"), {
      recursive: true,
    });
    writeFileSync(
      path.join(wsHttpAlt, ".git", "objects", "info", "http-alternates"),
      "https://example.invalid/objects/\n",
    );
    await assertBlockedEverywhere(wsHttpAlt, "http_alternates");

    // 2d. Hardlinked .git/refs/heads/main
    const wsHlRef = initRepo(baseDir, "ws-hl-ref", { "a.txt": "1\n" });
    const victimLooseRef = path.join(baseDir, "victim-loose-ref");
    writeFileSync(victimLooseRef, `${victimHeadOid}\n`);
    rmSync(path.join(wsHlRef, ".git", "refs", "heads", "main"), {
      force: true,
    });
    linkSync(
      victimLooseRef,
      path.join(wsHlRef, ".git", "refs", "heads", "main"),
    );
    await assertBlockedEverywhere(wsHlRef, "hardlinked_ref");

    // 2e. Hardlinked .git/index (victim staged secrets)
    const wsHlIndex = initRepo(baseDir, "ws-hl-index", { "a.txt": "1\n" });
    rmSync(path.join(wsHlIndex, ".git", "index"), { force: true });
    linkSync(
      path.join(victimRepo, ".git", "index"),
      path.join(wsHlIndex, ".git", "index"),
    );
    await assertBlockedEverywhere(wsHlIndex, "hardlinked_index");

    // 2f. Hardlinked .git/objects/pack/*.pack
    const victimPackDir = path.join(victimRepo, ".git", "objects", "pack");
    const packFile = readdirSync(victimPackDir).find((n) =>
      n.endsWith(".pack"),
    );
    expect(packFile).toBeDefined();
    if (packFile) {
      const wsHlPack = initRepo(baseDir, "ws-hl-pack", { "a.txt": "1\n" });
      mkdirSync(path.join(wsHlPack, ".git", "objects", "pack"), {
        recursive: true,
      });
      linkSync(
        path.join(victimPackDir, packFile),
        path.join(wsHlPack, ".git", "objects", "pack", packFile),
      );
      await assertBlockedEverywhere(wsHlPack, "hardlinked_pack");
    }

    if (process.platform !== "win32") {
      // 2g. Symlinked .git/index
      const wsSymIndex = initRepo(baseDir, "ws-sym-index", { "a.txt": "1\n" });
      rmSync(path.join(wsSymIndex, ".git", "index"), { force: true });
      symlinkSync(
        path.join(victimRepo, ".git", "index"),
        path.join(wsSymIndex, ".git", "index"),
      );
      await assertBlockedEverywhere(wsSymIndex, "symlink_index");

      // 2h. Symlinked .git/objects AND .git/refs together
      const wsSymObjRef = initRepo(baseDir, "ws-sym-obj-ref", {
        "a.txt": "1\n",
      });
      rmSync(path.join(wsSymObjRef, ".git", "objects"), {
        recursive: true,
        force: true,
      });
      rmSync(path.join(wsSymObjRef, ".git", "refs"), {
        recursive: true,
        force: true,
      });
      symlinkSync(
        path.join(victimRepo, ".git", "objects"),
        path.join(wsSymObjRef, ".git", "objects"),
      );
      symlinkSync(
        path.join(victimRepo, ".git", "refs"),
        path.join(wsSymObjRef, ".git", "refs"),
      );
      await assertBlockedEverywhere(wsSymObjRef, "symlink_objects_and_refs");

      // 2i. Symlinked .git/objects/pack and .git/packed-refs
      const wsSymPack = initRepo(baseDir, "ws-sym-pack", { "a.txt": "1\n" });
      rmSync(path.join(wsSymPack, ".git", "objects", "pack"), {
        recursive: true,
        force: true,
      });
      symlinkSync(
        victimPackDir,
        path.join(wsSymPack, ".git", "objects", "pack"),
      );
      symlinkSync(
        path.join(victimRepo, ".git", "packed-refs"),
        path.join(wsSymPack, ".git", "packed-refs"),
      );
      await assertBlockedEverywhere(wsSymPack, "symlink_pack_and_packed_refs");

      // 2j. Tampered ux-v3 shadow repo alternates targeting victim instead of repo
      const cleanRepo = initRepo(baseDir, "clean-shadow-check", {
        "a.txt": "1\n",
      });
      const fakeShadow = path.join(baseDir, "tampered-shadow");
      mkdirSync(path.join(fakeShadow, "objects", "info"), { recursive: true });
      writeFileSync(
        path.join(fakeShadow, "objects", "info", "alternates"),
        `${path.join(victimRepo, ".git", "objects")}\n`,
      );
      await expect(
        assertSafeUxV3GitControlFiles(cleanRepo, fakeShadow),
      ).rejects.toThrow(/alternates/iu);
    }
  });

  it("Group 3 (P1-3): blocks external/symlink/hardlink repo-local [include] and hardlinked .git/config with an identical sanitized error (zero 3-state oracle)", async () => {
    const baseDir = makeTempDir("linger-3514-p1-3-");
    const victimRepo = initRepo(baseDir, "victim-cred-repo", {
      "app.ts": "export const x = 1;\n",
    });
    runSetupGit(victimRepo, [
      "remote",
      "add",
      "origin",
      "https://token_secret_3514@github.com/org/private.git",
    ]);

    const outsideValidIni = path.join(victimRepo, ".git", "config");
    const outsideNonIni = path.join(baseDir, "outside-non-ini.txt");
    writeFileSync(outsideNonIni, "not valid ini line 1\n=== broken ===\n");
    const outsideMissing = path.join(baseDir, "outside-does-not-exist-3514");

    const { service, bridge, port } = await startHerdr(
      path.join(baseDir, "wt-state"),
    );

    const makeProbeCase = (name: string, setup: (repoDir: string) => void) => {
      const repoDir = initRepo(baseDir, name, { "README.md": "# probe\n" });
      setup(repoDir);
      return repoDir;
    };

    // Build all oracle states + hardlinked .git/config + intermediate symlink + transitive include
    const caseValidIni = makeProbeCase("oracle-valid-ini", (r) => {
      writeFileSync(
        path.join(r, ".git", "config"),
        `\n[include]\n\tpath = ${outsideValidIni}\n`,
        { flag: "a" },
      );
    });
    const caseNonIni = makeProbeCase("oracle-non-ini", (r) => {
      writeFileSync(
        path.join(r, ".git", "config"),
        `\n[include]\n\tpath = ${outsideNonIni}\n`,
        { flag: "a" },
      );
    });
    const caseMissing = makeProbeCase("oracle-missing", (r) => {
      writeFileSync(
        path.join(r, ".git", "config"),
        `\n[include]\n\tpath = ${outsideMissing}\n`,
        { flag: "a" },
      );
    });
    const caseRelEscape = makeProbeCase("oracle-rel-escape", (r) => {
      writeFileSync(
        path.join(r, ".git", "config"),
        "\n[include]\n\tpath = ../../victim-cred-repo/.git/config\n",
        { flag: "a" },
      );
    });
    const caseTransitive = makeProbeCase("oracle-transitive", (r) => {
      writeFileSync(
        path.join(r, ".git", "hop.gitconfig"),
        `[include]\n\tpath = ${outsideValidIni}\n`,
      );
      writeFileSync(
        path.join(r, ".git", "config"),
        "\n[include]\n\tpath = ./hop.gitconfig\n",
        { flag: "a" },
      );
    });
    const caseBadLocalIni = makeProbeCase("oracle-bad-local-ini", (r) => {
      writeFileSync(
        path.join(r, ".git", "bad-syntax.gitconfig"),
        "[core]\n\t=== invalid syntax line 2 ===\n",
      );
      writeFileSync(
        path.join(r, ".git", "config"),
        "\n[include]\n\tpath = ./bad-syntax.gitconfig\n",
        { flag: "a" },
      );
    });
    const caseHardlinkCfg = makeProbeCase("oracle-hl-cfg", (r) => {
      rmSync(path.join(r, ".git", "config"), { force: true });
      linkSync(outsideValidIni, path.join(r, ".git", "config"));
    });
    const caseHardlinkWtCfg = makeProbeCase("oracle-hl-wtcfg", (r) => {
      runSetupGit(r, ["config", "extensions.worktreeConfig", "true"]);
      linkSync(outsideValidIni, path.join(r, ".git", "config.worktree"));
    });

    const cases: { readonly label: string; readonly dir: string }[] = [
      { label: "outside_valid_ini", dir: caseValidIni },
      { label: "outside_non_ini", dir: caseNonIni },
      { label: "outside_missing", dir: caseMissing },
      { label: "rel_escape", dir: caseRelEscape },
      { label: "transitive_escape", dir: caseTransitive },
      { label: "bad_local_ini", dir: caseBadLocalIni },
      { label: "hardlink_config", dir: caseHardlinkCfg },
      { label: "hardlink_config_worktree", dir: caseHardlinkWtCfg },
    ];

    if (process.platform !== "win32") {
      const caseDirLink = makeProbeCase("oracle-dirlink", (r) => {
        symlinkSync(path.join(victimRepo, ".git"), path.join(r, "dirlink"));
        writeFileSync(
          path.join(r, ".git", "config"),
          "\n[include]\n\tpath = ../dirlink/config\n",
          { flag: "a" },
        );
      });
      cases.push({ label: "intermediate_dir_symlink", dir: caseDirLink });
    }

    const observedCompanionBodies = new Set<string>();
    const observedHerdrBodies = new Set<string>();

    for (const c of cases) {
      const probe = await probeDynamicGitConfigOverrides(c.dir);
      expect(probe, `${c.label}: probe`).toEqual({
        ok: false,
        reason: UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE,
      });

      const subEnv = await buildHardenedGitSubprocessEnv(c.dir);
      expect(subEnv, `${c.label}: buildHardenedGitSubprocessEnv`).toEqual({
        ok: false,
        reason: UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE,
      });

      const insp = await inspectWorkspaceGit(
        makeWs(c.dir, `ws_${c.label}`),
        {},
      );
      expect(insp, `${c.label}: inspectWorkspaceGit`).toEqual({
        ok: false,
        status: 403,
        code: "UNSAFE_GIT_CONFIG",
        message: UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE,
      });

      const gw = await startCompanion(baseDir, c.dir);
      const gwResp = await gw.getGit();
      const gwBody = await gwResp.text();
      expect(gwResp.status, `${c.label}: Companion HTTP`).toBe(403);
      observedCompanionBodies.add(gwBody);

      const herdrResp = await fetch(
        `http://127.0.0.1:${port}/herdr-core/worktrees/status?path=${encodeURIComponent(c.dir)}&include_pr=false`,
        { headers: { authorization: `Bearer ${bridge.token()}` } },
      );
      const herdrBody = await herdrResp.text();
      expect(herdrResp.status, `${c.label}: Herdr HTTP`).toBe(403);
      observedHerdrBodies.add(herdrBody);

      for (const body of [gwBody, herdrBody]) {
        expect(body).toContain(UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE);
        expect(body).not.toContain(baseDir);
        expect(body).not.toContain("victim-cred-repo");
        expect(body).not.toContain("token_secret_3514");
        expect(body).not.toMatch(/bad config line/iu);
      }

      expect(
        await service.listWorktrees(c.dir),
        `${c.label}: listWorktrees`,
      ).toMatchObject({
        ok: false,
        status: 403,
        code: "UNSAFE_GIT_CONFIG",
        message: UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE,
      });
    }

    // All oracle states must produce byte-for-byte identical HTTP 403 responses.
    expect(observedCompanionBodies.size).toBe(1);
    expect(observedHerdrBodies.size).toBe(1);
  });

  it("Group 4 (Benign controls): preserves normal repo, linked worktree lifecycle, --separate-git-dir, submodule, in-repo [include], and ux-v3 shadow repo", async () => {
    const baseDir = makeTempDir("linger-3514-benign-");
    const stateDir = path.join(baseDir, "wt-state");
    const uxState = path.join(baseDir, "ux-state");
    mkdirSync(uxState, { recursive: true });
    const { service } = await startHerdr(stateDir);
    const ux = new HerdrCoreUxV3Service({
      stateDir: uxState,
      homeDir: uxState,
    });

    // 4a. Normal repo + legitimate in-repo [include] path = ./local.gitconfig and ../repo-local.gitconfig
    const normalRepo = initRepo(baseDir, "benign-normal", {
      "src/app.ts": "export const val = 1;\n",
    });
    writeFileSync(
      path.join(normalRepo, ".git", "local.gitconfig"),
      "[user]\n\tname = Local Include User\n",
    );
    writeFileSync(
      path.join(normalRepo, "repo-local.gitconfig"),
      "[user]\n\temail = local@linger.dev\n",
    );
    writeFileSync(
      path.join(normalRepo, ".git", "config"),
      "\n[include]\n\tpath = ./local.gitconfig\n\tpath = ../repo-local.gitconfig\n",
      { flag: "a" },
    );

    writeFileSync(
      path.join(normalRepo, "src/app.ts"),
      "export const val = 2;\n",
    );
    const normalInsp = await inspectWorkspaceGit(
      makeWs(normalRepo, "ws_benign_normal"),
      {},
    );
    expect(normalInsp).toMatchObject({ ok: true, data: { is_git: true } });
    if (normalInsp.ok) expect(normalInsp.data.diff).toContain("val = 2");
    expect((await buildHardenedGitSubprocessEnv(normalRepo)).ok).toBe(true);

    // 4b. Legitimate linked worktree full lifecycle (create + list + status + remove with delete_branch)
    const wtRoot = path.join(baseDir, "managed-wts");
    const created = await service.createWorktree({
      repo_path: normalRepo,
      branch: "linger/benign-3514",
      worktree_root: wtRoot,
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const wtPath = realpathSync.native(created.data.path);

    const listed = await service.listWorktrees(normalRepo);
    expect(listed.ok).toBe(true);
    if (listed.ok) {
      expect(listed.data.some((entry) => entry.path === wtPath)).toBe(true);
    }
    expect(
      await service.inspectStatus(wtPath, { includePr: false }),
    ).toMatchObject({ ok: true, data: { is_git: true } });

    const removed = await service.removeWorktree({
      repo_path: normalRepo,
      path: wtPath,
      delete_branch: true,
    });
    expect(removed).toMatchObject({ ok: true, data: { removed: true } });
    expect(existsSync(wtPath)).toBe(false);

    // 4c. Legitimate --separate-git-dir repo + linked worktree
    const sepData = path.join(baseDir, "sep-data");
    const sepRepo = initRepo(
      baseDir,
      "sep-repo",
      { "index.ts": "export const s = 1;\n" },
      sepData,
    );
    runSetupGit(sepRepo, ["config", "core.worktree", sepRepo]);
    const sepWt = await service.createWorktree({
      repo_path: sepRepo,
      branch: "linger/sep-3514",
      worktree_root: path.join(baseDir, "sep-wts"),
    });
    expect(sepWt.ok).toBe(true);
    if (sepWt.ok) {
      expect((await service.listWorktrees(sepRepo)).ok).toBe(true);
      expect(
        await service.removeWorktree({
          repo_path: sepRepo,
          path: sepWt.data.path,
          delete_branch: true,
        }),
      ).toMatchObject({ ok: true });
    }

    // 4d. Legitimate git submodule checkout
    const subSrc = initRepo(baseDir, "sub-src", { "mod.ts": "export {};\n" });
    const superRepo = initRepo(baseDir, "super-repo", {
      "root.ts": "export {};\n",
    });
    runSetupGit(superRepo, [
      "-c",
      "protocol.file.allow=always",
      "submodule",
      "add",
      pathToFileURL(subSrc).href,
      "vendor/sub",
    ]);
    runSetupGit(superRepo, ["commit", "-m", "add submodule"]);
    const subCheckout = path.join(superRepo, "vendor", "sub");
    expect(
      await inspectWorkspaceGit(makeWs(subCheckout, "ws_sub"), {}),
    ).toMatchObject({ ok: true, data: { is_git: true } });

    // 4e. Legitimate ux-v3 shadow repo (with controlled shadow objects/info/alternates)
    const cp = await ux.createCheckpoint(normalRepo, "term-1", "msg-1");
    expect(cp.captured_file_count).toBeGreaterThanOrEqual(1);
    const repoHash = createHash("sha256")
      .update(path.resolve(normalRepo))
      .digest("hex")
      .slice(0, 32);
    const shadowDir = path.join(uxState, "checkpoints", repoHash);
    expect(
      existsSync(path.join(shadowDir, "objects", "info", "alternates")),
    ).toBe(true);

    writeFileSync(
      path.join(normalRepo, "src/app.ts"),
      "export const val = 3;\n",
    );
    const preview = await ux.previewRewind(normalRepo, "term-1", "msg-1");
    expect(preview?.affected_files).toBeGreaterThanOrEqual(1);
    const rewound = await ux.executeRewind({
      repo_root: normalRepo,
      address: "term-1",
      message_id: "msg-1",
      mode: "code",
    });
    expect(rewound?.code_restored).toBe(true);
    expect((await ux.checkLanded(normalRepo, "main", "main")).landed).toBe(
      true,
    );
  });
});
